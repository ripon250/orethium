//! Separate, optional local developer process. One transaction per process.
//! Only the client role holds a decryption key. No secret material in argv.
mod air;
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use std::io::{self, BufRead, Read, Write};
use tfhe::{
    core_crypto::prelude::{CiphertextModulus, LweCiphertext, lwe_ciphertext_add_assign},
    shortint::{
        ClientKey, parameters::v1_9::V1_9_PARAM_MESSAGE_2_CARRY_2_KS_PBS_TUNIFORM_2M128 as PARAMS,
    },
};

type Result<T> = std::result::Result<T, &'static str>;
const WORDS: usize = PARAMS.glwe_dimension.0 * PARAMS.polynomial_size.0 + 1;
const MAX_LINE: usize = 432_000;
const MAX_PROOF: usize = 262_144;

fn bytes(value: &Value, limit: usize) -> Result<Vec<u8>> {
    let s = value.as_str().ok_or("Expected binary field")?;
    if s.is_empty() || s.len() > 4 * limit.div_ceil(3) {
        return Err("Field too large");
    }
    let buffer = STANDARD.decode(s).map_err(|_| "Malformed base64")?;
    if buffer.len() > limit || STANDARD.encode(&buffer) != s {
        return Err("Noncanonical field");
    }
    Ok(buffer)
}

fn encode(words: &[u64]) -> String {
    STANDARD.encode(
        words
            .iter()
            .flat_map(|x| x.to_le_bytes())
            .collect::<Vec<_>>(),
    )
}

fn words(value: &Value, count: usize) -> Result<Vec<u64>> {
    let v = bytes(value, count * 8)?;
    if v.len() != count * 8 {
        return Err("Wrong ciphertext size");
    }
    let words = v
        .as_chunks::<8>()
        .0
        .iter()
        .map(|chunk| u64::from_le_bytes(*chunk))
        .collect::<Vec<_>>();
    // A shape check rejects trivial public encodings. Well-formedness and
    // common key ownership require a trusted, authenticated encrypting client.
    if words
        .as_chunks::<WORDS>()
        .0
        .iter()
        .any(|ct| ct[..WORDS - 1].iter().all(|&word| word == 0))
    {
        return Err("Trivial input forbidden");
    }
    Ok(words)
}

fn add(left: &[u64], right: &[u64]) -> Vec<u64> {
    let modulus = CiphertextModulus::new_native();
    let mut output = LweCiphertext::from_container(left.to_owned(), modulus);
    let rhs = LweCiphertext::from_container(right, modulus);
    lwe_ciphertext_add_assign(&mut output, &rhs);
    output.into_container()
}

fn prove(binding: &Value, input: &Value) -> Result<Value> {
    let c = words(input, WORDS * 2)?;
    let (left, right) = c.split_at(WORDS);
    let sum = add(left, right);
    let proof = air::prove(air::Statement::new(
        &bytes(binding, 32)?,
        left,
        right,
        &sum,
    )?)?;
    if proof.len() > MAX_PROOF {
        return Err("Proof too long");
    }
    Ok(json!([encode(&sum), STANDARD.encode(proof)]))
}

fn check(binding: &Value, input: &Value, result: &Value, proof: &Value) -> Result<Vec<u64>> {
    let c = words(input, WORDS * 2)?;
    let (left, right) = c.split_at(WORDS);
    let sum = words(result, WORDS)?;
    // Recompute before proof parsing. This inexpensive independent check
    // is mandatory even when a STARK verifies.
    if sum
        .iter()
        .enumerate()
        .any(|(i, &v)| v != left[i].wrapping_add(right[i]))
    {
        return Err("Unexpected encrypted output");
    }
    let statement = air::Statement::new(&bytes(binding, 32)?, left, right, &sum)?;
    air::verify(statement, &bytes(proof, MAX_PROOF)?)?;
    Ok(sum)
}

fn receive<const N: usize>() -> Result<[Value; N]> {
    let mut line = Vec::new();
    io::stdin()
        .lock()
        .take(MAX_LINE as u64 + 1)
        .read_until(b'\n', &mut line)
        .map_err(|_| "Input failed")?;
    if line.len() > MAX_LINE || line.last() != Some(&b'\n') {
        return Err("Expected bounded line");
    }
    let fields: Vec<Value> = serde_json::from_slice(&line).map_err(|_| "Invalid request")?;
    fields.try_into().map_err(|_| "Wrong argument count")
}

fn send(value: Value) -> Result<()> {
    let mut out = io::stdout().lock();
    writeln!(out, "{value}")
        .and_then(|_| out.flush())
        .map_err(|_| "Output failed")
}

// Each pair gets its own ephemeral key. A remote job never receives the
// plaintext, a client key, or an intermediate decrypted digit.
fn add_digit(
    x: u64,
    y: u64,
    exchange: &mut impl FnMut(&Value) -> Result<[Value; 3]>,
) -> Result<u64> {
    let key = ClientKey::new(PARAMS);
    let mut left = key.encrypt(x);
    let right = key.encrypt(y);
    if left.ct.as_ref().len() != WORDS || !left.ct.ciphertext_modulus().is_native_modulus() {
        return Err("Unexpected TFHE profile");
    }
    let input = Value::String(encode(&[left.ct.as_ref(), right.ct.as_ref()].concat()));
    let [binding, result, proof] = exchange(&input)?;
    let sum = check(&binding, &input, &result, &proof)?;
    left.ct.as_mut().copy_from_slice(&sum);
    let clear = key.decrypt_message_and_carry(&left);
    if clear != x + y {
        return Err("Client result mismatch");
    }
    Ok(clear)
}

#[derive(Clone, Copy)]
enum Width {
    TwoBits,
    Unsigned16,
}

// Radix-4 decomposition keeps every encrypted job identical to ADD-1.
// Each decrypted digit sum includes its carry (0..=6). Weighting those
// full sums propagates carries locally, including the seventeenth bit.
fn add_checked(
    [x, y]: [Value; 2],
    width: Width,
    mut exchange: impl FnMut(&Value) -> Result<[Value; 3]>,
) -> Result<u64> {
    const RADIX: u64 = 4;
    const _: () = assert!(PARAMS.message_modulus.0 == RADIX);
    let digits = match width {
        Width::TwoBits => 1,
        Width::Unsigned16 => 8,
    };
    let parse = |v: Value| {
        v.as_u64()
            .filter(|&n| n < RADIX.pow(digits))
            .ok_or("Input outside profile")
    };
    let (x, y) = (parse(x)?, parse(y)?);
    let mut total = 0;
    for i in 0..digits {
        let weight = RADIX.pow(i);
        let digit = add_digit(x / weight % RADIX, y / weight % RADIX, &mut exchange)?;
        total += digit * weight;
    }
    if total != x + y {
        return Err("Client sum mismatch");
    }
    Ok(total)
}

fn client(width: Width) -> Result<()> {
    let total = add_checked(receive()?, width, |input| {
        send(input.clone())?;
        receive()
    })?;
    send(json!(total))
}

fn run() -> Result<()> {
    if std::env::args_os().len() != 2 {
        return Err("Expected one role");
    }
    match std::env::args().nth(1).as_deref() {
        Some("client") => client(Width::TwoBits),
        Some("client-u16") => client(Width::Unsigned16),
        Some("prove") => {
            let [binding, input] = receive()?;
            send(prove(&binding, &input)?)
        }
        Some("verify") => {
            let [binding, input, result, proof] = receive()?;
            check(&binding, &input, &result, &proof)?;
            send(json!(true))
        }
        _ => Err("Unknown role"),
    }
}

fn main() -> std::process::ExitCode {
    if run().is_ok() {
        std::process::ExitCode::SUCCESS
    } else {
        eprintln!("Private addition rejected");
        std::process::ExitCode::FAILURE
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ciphertext_addition_and_proof_round_trip() {
        let key = ClientKey::new(PARAMS);
        let binding = json!(STANDARD.encode([7u8; 32]));
        for (a, b) in [(0, 0), (0, 3), (2, 1), (3, 3)] {
            let mut x = key.encrypt(a);
            let y = key.encrypt(b);
            let input = json!(encode(&[x.ct.as_ref(), y.ct.as_ref()].concat()));
            let pair = prove(&binding, &input).unwrap();
            let output = check(&binding, &input, &pair[0], &pair[1]).unwrap();
            x.ct.as_mut().copy_from_slice(&output);
            assert_eq!(key.decrypt_message_and_carry(&x), a + b);
            let mut tampered = bytes(&pair[1], MAX_PROOF).unwrap();
            *tampered.last_mut().unwrap() ^= 1;
            assert!(
                check(
                    &binding,
                    &input,
                    &pair[0],
                    &json!(STANDARD.encode(&tampered))
                )
                .is_err()
            );
            assert!(
                check(
                    &json!(STANDARD.encode([8u8; 32])),
                    &input,
                    &pair[0],
                    &pair[1]
                )
                .is_err()
            );
            let mut bad = output.clone();
            bad[WORDS - 1] ^= 1;
            assert!(check(&binding, &input, &json!(encode(&bad)), &pair[1]).is_err());
            let c = words(&input, WORDS * 2).unwrap();
            let (l, r) = c.split_at(WORDS);
            let wrong = air::Statement::new(&[7u8; 32], l, r, &bad).unwrap();
            assert!(air::verify(wrong, &bytes(&pair[1], MAX_PROOF).unwrap()).is_err());
        }
    }

    #[test]
    fn malformed_and_trivial_inputs_rejected() {
        let zero = json!(encode(&vec![0; WORDS * 2]));
        assert!(words(&zero, WORDS * 2).is_err());
        assert!(words(&json!("AQ=="), WORDS).is_err());
        assert!(bytes(&json!("AB=="), 1).is_err());
        assert!(bytes(&json!("AQI="), 1).is_err());
    }

    #[test]
    fn wide_client_verifies_every_digit_and_propagates_carries() {
        for (x, y) in [(0, 0), (255, 1), (65535, 1), (65535, 65535), (43210, 12345)] {
            let mut rounds = 0;
            let sum = add_checked([json!(x), json!(y)], Width::Unsigned16, |input| {
                rounds += 1;
                let binding = json!(STANDARD.encode([rounds; 32]));
                let [output, proof] = serde_json::from_value(prove(&binding, input)?).unwrap();
                Ok([binding, output, proof])
            });
            assert_eq!(sum, Ok(x + y));
            assert_eq!(rounds, 8);
        }
    }

    #[test]
    fn wide_client_rejects_out_of_range_or_replaced_digit() {
        for invalid in [
            json!(-1),
            json!(65536),
            json!(1.25),
            json!("0"),
            Value::Null,
        ] {
            for pair in [[invalid.clone(), json!(0)], [json!(0), invalid]] {
                assert!(add_checked(pair, Width::Unsigned16, |_| panic!("dispatched")).is_err());
            }
        }
        let mut first = None;
        let mut rounds = 0;
        let sum = add_checked([json!(0), json!(0)], Width::Unsigned16, |input| {
            rounds += 1;
            if let Some(previous) = first.take() {
                return Ok(previous);
            }
            let binding = json!(STANDARD.encode([1u8; 32]));
            let [output, proof] = serde_json::from_value(prove(&binding, input)?).unwrap();
            let response = [binding, output, proof];
            first = Some(response.clone());
            Ok(response)
        });
        assert!(sum.is_err());
        assert_eq!(rounds, 2);
    }
}
