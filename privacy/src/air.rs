//! A transparent proof over public TFHE ciphertext words, never a proof of
//! plaintext validity. The final row of a Winterfell trace is exempt from
//! transition constraints. Place every coefficient on an even row and pad
//! with zeros, so even the ciphertext body is constrained.
use sha3::{Digest, Sha3_256};
use winterfell::{
    AcceptableOptions, Air, AirContext, Assertion, AuxRandElements, BatchingMethod,
    CompositionPoly, CompositionPolyTrace, ConstraintCompositionCoefficients,
    DefaultConstraintCommitment, DefaultConstraintEvaluator, DefaultTraceLde, EvaluationFrame,
    FieldExtension, PartitionOptions, Proof, ProofOptions, Prover, StarkDomain, TraceInfo,
    TracePolyTable, TraceTable, TransitionConstraintDegree,
    crypto::{DefaultRandomCoin, MerkleTree, hashers::Blake3_256},
    math::{FieldElement, ToElements, fields::f128::BaseElement as F},
    matrix::ColMatrix,
};

use super::{Result, WORDS};
type Hash = Blake3_256<F>;
type Coin = DefaultRandomCoin<Hash>;
const CELLS: usize = WORDS.next_power_of_two();
const ROWS: usize = 2 * CELLS;
const MODULUS: u128 = 1 << 64;

#[derive(Clone)]
pub struct Statement {
    binding: [u8; 32],
    differences: Vec<F>,
}

impl Statement {
    pub fn new(binding: &[u8], a: &[u64], b: &[u64], sum: &[u64]) -> Result<Self> {
        if binding.len() != 32 || [a, b, sum].iter().any(|c| c.len() != WORDS) {
            return Err("Unexpected statement dimensions");
        }
        let mut digest = Sha3_256::new();
        digest.update(b"OTH/TFHE-ADD/STARK/1\0");
        digest.update(binding);
        for words in [a, b, sum] {
            for word in words {
                digest.update(word.to_le_bytes());
            }
        }
        // With public u64 words and a 128-bit field, the integer difference
        // is in [-(2^64-1), 2^65-2]. A correct modular sum has difference
        // either zero or exactly 2^64. Both are distinct in this field.
        let mut differences = vec![F::ZERO; CELLS];
        for i in 0..WORDS {
            differences[i] = F::new(a[i] as u128 + b[i] as u128) - F::new(sum[i] as u128);
        }
        Ok(Self {
            binding: digest.finalize().into(),
            differences,
        })
    }
}

impl ToElements<F> for Statement {
    fn to_elements(&self) -> Vec<F> {
        self.binding
            .as_chunks::<8>()
            .0
            .iter()
            .map(|chunk| F::new(u64::from_le_bytes(*chunk) as u128))
            .collect()
    }
}

struct Addition {
    context: AirContext<F>,
    values: Vec<F>,
}
impl Air for Addition {
    type BaseField = F;
    type PublicInputs = Statement;

    fn new(info: TraceInfo, inputs: Statement, options: ProofOptions) -> Self {
        Self {
            context: AirContext::new(info, vec![TransitionConstraintDegree::new(2)], 1, options),
            values: inputs.differences,
        }
    }

    fn context(&self) -> &AirContext<F> {
        &self.context
    }
    fn evaluate_transition<E: FieldElement + From<F>>(
        &self,
        frame: &EvaluationFrame<E>,
        _: &[E],
        result: &mut [E],
    ) {
        let d = frame.current()[0];
        result[0] = d * (d - E::from(F::new(MODULUS)));
    }
    fn get_assertions(&self) -> Vec<Assertion<F>> {
        vec![Assertion::sequence(0, 0, 2, self.values.clone())]
    }
}

fn options() -> ProofOptions {
    ProofOptions::new(
        48,
        8,
        0,
        FieldExtension::None,
        8,
        31,
        BatchingMethod::Linear,
        BatchingMethod::Linear,
    )
}

struct AdditionProver(Statement, ProofOptions);

impl Prover for AdditionProver {
    type BaseField = F;
    type Air = Addition;
    type Trace = TraceTable<F>;
    type HashFn = Hash;
    type VC = MerkleTree<Hash>;
    type RandomCoin = Coin;
    type TraceLde<E: FieldElement<BaseField = F>> = DefaultTraceLde<E, Hash, Self::VC>;
    type ConstraintCommitment<E: FieldElement<BaseField = F>> =
        DefaultConstraintCommitment<E, Hash, Self::VC>;
    type ConstraintEvaluator<'a, E: FieldElement<BaseField = F>> =
        DefaultConstraintEvaluator<'a, Addition, E>;

    fn get_pub_inputs(&self, _: &Self::Trace) -> Statement {
        self.0.clone()
    }
    fn options(&self) -> &ProofOptions {
        &self.1
    }
    fn new_trace_lde<E: FieldElement<BaseField = F>>(
        &self,
        info: &TraceInfo,
        matrix: &ColMatrix<F>,
        domain: &StarkDomain<F>,
        parts: PartitionOptions,
    ) -> (Self::TraceLde<E>, TracePolyTable<E>) {
        DefaultTraceLde::new(info, matrix, domain, parts)
    }
    fn build_constraint_commitment<E: FieldElement<BaseField = F>>(
        &self,
        trace: CompositionPolyTrace<E>,
        columns: usize,
        domain: &StarkDomain<F>,
        parts: PartitionOptions,
    ) -> (Self::ConstraintCommitment<E>, CompositionPoly<E>) {
        DefaultConstraintCommitment::new(trace, columns, domain, parts)
    }
    fn new_evaluator<'a, E: FieldElement<BaseField = F>>(
        &self,
        air: &'a Addition,
        elements: Option<AuxRandElements<E>>,
        coefficients: ConstraintCompositionCoefficients<E>,
    ) -> Self::ConstraintEvaluator<'a, E> {
        DefaultConstraintEvaluator::new(air, elements, coefficients)
    }
}

pub fn prove(inputs: Statement) -> Result<Vec<u8>> {
    let mut trace = TraceTable::new(1, ROWS);
    for (i, d) in inputs.differences.iter().enumerate() {
        trace.set(0, i * 2, *d);
        trace.set(0, i * 2 + 1, F::ZERO);
    }
    AdditionProver(inputs, options())
        .prove(trace)
        .map(|p| p.to_bytes())
        .map_err(|_| "STARK creation failed")
}

pub fn verify(inputs: Statement, bytes: &[u8]) -> Result<()> {
    let proof = Proof::from_bytes(bytes).map_err(|_| "Malformed proof")?;
    if proof.trace_info() != &TraceInfo::new(1, ROWS)
        || proof.options() != &options()
        || proof.to_bytes() != bytes
    {
        return Err("Unapproved proof profile");
    }
    winterfell::verify::<Addition, Hash, Coin, MerkleTree<Hash>>(
        proof,
        inputs,
        &AcceptableOptions::OptionSet(vec![options()]),
    )
    .map_err(|_| "STARK verification failed")
}
