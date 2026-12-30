//! No long-lived handles or secret output. Each call is either a public
//! review or a single use of an unlocked account. No remote invocation.
mod handoff;
use orethium_local::wallet::{EXPORT_BYTES, MAX_REPLY, MAX_REQUEST, SEED_BYTES, request};
use std::panic::{AssertUnwindSafe, catch_unwind};
use zeroize::Zeroize;
#[cfg(feature = "android")]
use zeroize::Zeroizing;

fn valid_key_len(secret: usize) -> bool {
    matches!(secret, 0 | SEED_BYTES | EXPORT_BYTES)
}

/// C ABI v1. Success returns the exact number of public UTF-8 bytes written.
/// Failure returns zero. The output is never NUL terminated.
///
/// # Safety
/// A nonzero secret length requires a writable secret buffer of that length.
/// The input must be readable for input_len bytes. Output must be writable for
/// output_len bytes. All buffers must be disjoint and valid for the entire call.
/// The caller owns all buffers and must wipe secret inputs even on early failure.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn oth_wallet_v1(
    secret: *mut u8,
    secret_len: usize,
    input: *const u8,
    input_len: usize,
    output: *mut u8,
    output_len: usize,
) -> usize {
    // SAFETY: the raw pointers obey the ABI contract above.
    unsafe {
        call(
            Mode::Wallet,
            secret,
            secret_len,
            input,
            input_len,
            output,
            output_len,
        )
    }
}

/// C ABI for password-approved encrypted transfers. No key export or broadcast.
///
/// # Safety
/// Same disjoint buffer requirements as oth_wallet_v1. The password is a
/// writable disposable UTF-8 buffer. Empty password means public review.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn oth_handoff_v1(
    password: *mut u8,
    password_len: usize,
    input: *const u8,
    input_len: usize,
    output: *mut u8,
    output_len: usize,
) -> usize {
    // SAFETY: caller owns all disjoint buffers until this call returns.
    unsafe {
        call(
            Mode::Handoff,
            password,
            password_len,
            input,
            input_len,
            output,
            output_len,
        )
    }
}

#[derive(Copy, Clone)]
enum Mode {
    Wallet,
    Handoff,
}
impl Mode {
    fn valid(self, secret: usize, input: usize) -> bool {
        match self {
            Self::Wallet => valid_key_len(secret) && (1..=MAX_REQUEST).contains(&input),
            Self::Handoff => handoff::valid_size(secret, input),
        }
    }
    fn run(self, secret: &[u8], input: &[u8]) -> Option<Vec<u8>> {
        match self {
            Self::Wallet => request(secret, input).ok(),
            Self::Handoff => handoff::execute(secret, input),
        }
    }
}

/// Borrow the caller's single-use secret without making another heap copy.
/// The owner remains responsible for clearing any copies held by its runtime.
struct Disposable<'a>(&'a mut [u8]);

impl Drop for Disposable<'_> {
    fn drop(&mut self) {
        self.0.zeroize();
    }
}

// Compare addresses without adding lengths, which could wrap. Never create
// shared and exclusive views of the same storage at the FFI boundary.
fn overlaps(a: *const u8, a_len: usize, b: *const u8, b_len: usize) -> bool {
    if a_len == 0 || b_len == 0 {
        return false;
    }
    if a.addr() <= b.addr() {
        b.addr() - a.addr() < a_len
    } else {
        a.addr() - b.addr() < b_len
    }
}

unsafe fn call(
    mode: Mode,
    secret: *mut u8,
    secret_len: usize,
    input: *const u8,
    input_len: usize,
    output: *mut u8,
    output_len: usize,
) -> usize {
    // Never dereference a null pointer or an unsupported length. For valid
    // secret buffers, erase on every exit, including a rejected request or
    // missing output. Check the request size separately before reading it.
    let supported = match mode {
        Mode::Wallet => valid_key_len(secret_len),
        Mode::Handoff => secret_len <= handoff::MAX_PASSWORD,
    };
    if !supported || (secret_len > 0 && secret.is_null()) {
        return 0;
    }
    let aliased = overlaps(secret, secret_len, input, input_len)
        || overlaps(secret, secret_len, output, output_len)
        || overlaps(input, input_len, output, output_len);
    catch_unwind(AssertUnwindSafe(|| {
        let unlocked = Disposable(if secret_len == 0 {
            &mut []
        } else {
            // SAFETY: a nonempty secret is a valid, writable, disjoint
            // buffer according to the C ABI, including on argument errors.
            unsafe { std::slice::from_raw_parts_mut(secret, secret_len) }
        });
        if input.is_null()
            || output.is_null()
            || aliased
            || !mode.valid(secret_len, input_len)
            || output_len != MAX_REPLY
        {
            return 0;
        }
        // SAFETY: input is a nonempty, bounded, caller-owned buffer.
        let bytes = unsafe { std::slice::from_raw_parts(input, input_len) };
        let Some(reply) = mode.run(unlocked.0, bytes) else {
            return 0;
        };
        if reply.len() > output_len {
            return 0;
        }
        // SAFETY: output has fixed length and never aliases the Rust Vec.
        unsafe { std::ptr::copy_nonoverlapping(reply.as_ptr(), output, reply.len()) };
        reply.len()
    }))
    .unwrap_or(0)
}

#[cfg(feature = "android")]
#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_orethium_wallet_OthWallet_executeNative<'frame>(
    env: jni::EnvUnowned<'frame>,
    _class: jni::objects::JClass<'frame>,
    secret: jni::objects::JByteArray<'frame>,
    input: jni::objects::JByteArray<'frame>,
) -> jni::objects::JByteArray<'frame> {
    java_call(Mode::Wallet, env, secret, input)
}

#[cfg(feature = "android")]
#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_orethium_wallet_OthWallet_handoffNative<'frame>(
    env: jni::EnvUnowned<'frame>,
    _class: jni::objects::JClass<'frame>,
    password: jni::objects::JByteArray<'frame>,
    input: jni::objects::JByteArray<'frame>,
) -> jni::objects::JByteArray<'frame> {
    java_call(Mode::Handoff, env, password, input)
}

#[cfg(feature = "android")]
fn java_call<'frame>(
    mode: Mode,
    mut env: jni::EnvUnowned<'frame>,
    secret: jni::objects::JByteArray<'frame>,
    input: jni::objects::JByteArray<'frame>,
) -> jni::objects::JByteArray<'frame> {
    env.with_env(|scope| -> jni::errors::Result<_> {
        if !mode.valid(secret.len(scope)?, input.len(scope)?) {
            return Ok(jni::objects::JByteArray::default());
        }
        let unlocked = Zeroizing::new(scope.convert_byte_array(&secret)?);
        let bytes = scope.convert_byte_array(&input)?;
        match mode.run(&unlocked, &bytes) {
            Some(reply) => scope.byte_array_from_slice(&reply),
            None => Ok(jni::objects::JByteArray::default()),
        }
    })
    .resolve::<jni::errors::ThrowRuntimeExAndDefault>()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn empty_and_adjacent_ranges_do_not_overlap() {
        let bytes = [0u8; 32];
        let first = bytes.as_ptr();
        let second = bytes[16..].as_ptr();
        assert!(!overlaps(first, 0, first, 32));
        assert!(!overlaps(first, 16, second, 16));
        assert!(!overlaps(second, 16, first, 16));
        assert!(overlaps(first, 17, second, 16));
        assert!(overlaps(second, 16, first, 17));
        assert!(overlaps(first, 32, first, 1));
    }

    #[test]
    fn aliased_buffers_fail_before_request_processing_and_consume_the_secret() {
        let data = br#"{"op":"address"}"#;
        for mode in [Mode::Wallet, Mode::Handoff] {
            for pair in 0..3 {
                let mut key = [7; SEED_BYTES];
                let mut out = vec![55; MAX_REPLY + SEED_BYTES];
                let output = out.as_mut_ptr();
                let secret = if pair == 0 {
                    output.wrapping_add(MAX_REPLY - 1)
                } else {
                    key.as_mut_ptr()
                };
                let input = match pair {
                    0 => data.as_ptr(),
                    1 => secret.wrapping_add(1).cast_const(),
                    _ => output.wrapping_add(1).cast_const(),
                };
                // SAFETY: these are valid raw ranges. The internal call checks
                // overlap before it ever reads input or writes a reply.
                let count = unsafe {
                    call(
                        mode,
                        secret,
                        SEED_BYTES,
                        input,
                        data.len(),
                        output,
                        MAX_REPLY,
                    )
                };
                assert_eq!(count, 0);
                if pair == 0 {
                    assert!(
                        out[MAX_REPLY - 1..MAX_REPLY - 1 + SEED_BYTES]
                            .iter()
                            .all(|&b| b == 0)
                    );
                    assert!(out[..MAX_REPLY - 1].iter().all(|&b| b == 55));
                } else {
                    assert!(key.iter().all(|&b| b == 0));
                    assert!(out.iter().all(|&b| b == 55));
                }
            }
        }
    }

    #[test]
    fn invalid_pointers_and_sizes_never_report_success() {
        let mut secret = [0; SEED_BYTES];
        let mut out = [0; MAX_REPLY];
        let input = br#"{"op":"address"}"#;
        // SAFETY: valid secret buffers are writable even on rejected requests.
        // Invalid input and output buffers are never accessed.
        unsafe {
            assert_eq!(
                oth_wallet_v1(
                    std::ptr::null_mut(),
                    secret.len(),
                    input.as_ptr(),
                    input.len(),
                    out.as_mut_ptr(),
                    out.len()
                ),
                0
            );
            assert_eq!(
                oth_wallet_v1(
                    secret.as_mut_ptr(),
                    secret.len(),
                    input.as_ptr(),
                    input.len(),
                    out.as_mut_ptr(),
                    out.len() - 1
                ),
                0
            );
            assert_eq!(
                oth_wallet_v1(
                    secret.as_mut_ptr(),
                    secret.len(),
                    std::ptr::null(),
                    0,
                    out.as_mut_ptr(),
                    out.len()
                ),
                0
            );
            assert_eq!(
                oth_wallet_v1(
                    secret.as_mut_ptr(),
                    secret.len(),
                    input.as_ptr(),
                    input.len(),
                    std::ptr::null_mut(),
                    out.len()
                ),
                0
            );
        }
    }

    #[test]
    fn early_rejections_consume_valid_single_use_secrets() {
        for (mode, size) in [
            (Mode::Wallet, SEED_BYTES),
            (Mode::Wallet, EXPORT_BYTES),
            (Mode::Handoff, 1),
            (Mode::Handoff, handoff::MAX_PASSWORD),
        ] {
            for failure in 0..4 {
                let mut secret = vec![7; size];
                let mut out = vec![55; MAX_REPLY];
                let input = [0; 65];
                let data = if failure == 0 {
                    std::ptr::null()
                } else {
                    input.as_ptr()
                };
                let len = if failure == 1 { 0 } else { input.len() };
                let dest = if failure == 2 {
                    std::ptr::null_mut()
                } else {
                    out.as_mut_ptr()
                };
                let capacity = if failure == 3 {
                    MAX_REPLY - 1
                } else {
                    MAX_REPLY
                };
                // SAFETY: the supplied secret is valid for the entire call.
                // Null data and output pointers are rejected before use.
                let count =
                    unsafe { call(mode, secret.as_mut_ptr(), size, data, len, dest, capacity) };
                assert_eq!(count, 0);
                assert!(secret.iter().all(|&x| x == 0));
                assert!(out.iter().all(|&x| x == 55));
            }
        }
    }

    #[test]
    fn valid_request_consumes_the_supplied_secret() {
        use aes_gcm::aead::{OsRng, rand_core::RngCore};
        let mut secret = [0; SEED_BYTES];
        OsRng.try_fill_bytes(&mut secret).unwrap();
        let input = br#"{"op":"address"}"#;
        let mut out = vec![0; MAX_REPLY];
        // SAFETY: all three buffers are distinct and have their stated sizes.
        let count = unsafe {
            oth_wallet_v1(
                secret.as_mut_ptr(),
                secret.len(),
                input.as_ptr(),
                input.len(),
                out.as_mut_ptr(),
                out.len(),
            )
        };
        assert!(count > 0);
        assert!(secret.iter().all(|&x| x == 0));
    }

    #[test]
    fn invalid_operation_erases_the_supplied_secret() {
        let mut secret = [7; SEED_BYTES];
        let mut out = [0; MAX_REPLY];
        let input = br#"{"op":"send"}"#;
        // SAFETY: all three buffers are separate and provided at exact size.
        let count = unsafe {
            oth_wallet_v1(
                secret.as_mut_ptr(),
                secret.len(),
                input.as_ptr(),
                input.len(),
                out.as_mut_ptr(),
                out.len(),
            )
        };
        assert_eq!(count, 0);
        assert!(secret.iter().all(|&x| x == 0));
    }
}
