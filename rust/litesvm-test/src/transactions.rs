//! Decoded execution results, with raw LiteSVM metadata retained for
//! inspection.

use litesvm::types::{FailedTransactionMetadata, TransactionMetadata};
use phoenix_rise_core::events::{
    ExecutedInstructionView, ParsedTransactionEvents, advance_inner_path,
    parse_events_from_executed_instructions_with_errors,
};
use phoenix_rise_core::transaction_errors::{TransactionFailure, parse_transaction_error};
use solana_instruction::Instruction;
use solana_instruction::error::InstructionError;
use solana_message::Message;
use solana_pubkey::Pubkey;

use crate::{FixtureActor, SdkLocalnetContext, parse_pubkey};

/// A successful transaction and the instructions needed to decode its events.
#[derive(Debug)]
pub struct SentTransaction {
    pub metadata: TransactionMetadata,
    instructions: Vec<Instruction>,
    executed: Vec<ExecutedInstruction>,
    phoenix_program_id: Pubkey,
}

impl SentTransaction {
    pub fn instructions(&self) -> &[Instruction] {
        &self.instructions
    }

    /// Decode Phoenix events, including nested CPI calls. Parse failures and
    /// orphan logs remain visible rather than silently discarding them.
    pub fn events(&self) -> ParsedTransactionEvents<'_> {
        parse_events_from_executed_instructions_with_errors(
            self.executed.iter().map(|ix| ExecutedInstructionView {
                program_id: ix.program_id.as_ref(),
                data: &ix.data,
                stack_path: &ix.stack_path,
            }),
            self.phoenix_program_id.as_ref(),
        )
    }
}

#[derive(Debug)]
struct ExecutedInstruction {
    program_id: Pubkey,
    data: Vec<u8>,
    stack_path: Vec<u8>,
}

fn execution_trace(
    instructions: &[Instruction],
    metadata: &TransactionMetadata,
    account_keys: &[Pubkey],
) -> Vec<ExecutedInstruction> {
    let mut trace = Vec::new();
    for (index, ix) in instructions.iter().enumerate() {
        trace.push(ExecutedInstruction {
            program_id: ix.program_id,
            data: ix.data.clone(),
            stack_path: vec![index as u8],
        });
        let mut path = Vec::new();
        for inner in metadata.inner_instructions.get(index).into_iter().flatten() {
            advance_inner_path(&mut path, Some(u32::from(inner.stack_height)));
            let mut stack_path = vec![index as u8];
            stack_path.extend_from_slice(&path);
            trace.push(ExecutedInstruction {
                program_id: account_keys[usize::from(inner.instruction.program_id_index)],
                data: inner.instruction.data.clone(),
                stack_path,
            });
        }
    }
    trace
}

/// A send/setup failure with decoded program context when the runtime supplies
/// it.
#[derive(Debug, thiserror::Error)]
#[error("{message}")]
pub struct LocalnetTransactionError {
    pub metadata: Option<Box<FailedTransactionMetadata>>,
    pub parsed: Option<Box<TransactionFailure>>,
    message: String,
}

impl LocalnetTransactionError {
    fn setup(message: String) -> Self {
        Self {
            metadata: None,
            parsed: None,
            message,
        }
    }

    pub fn error_name(&self) -> Option<&'static str> {
        self.parsed.as_ref()?.failure.as_ref()?.error_name
    }

    pub fn error_code(&self) -> Option<u32> {
        let parsed = self.parsed.as_ref()?;
        if let Some(code) = parsed
            .failure
            .as_ref()
            .and_then(|failure| failure.error_code)
        {
            return Some(code);
        }
        match &parsed.error {
            InstructionError::Custom(code) => Some(*code),
            _ => None,
        }
    }

    pub fn instruction_index(&self) -> Option<u8> {
        self.parsed.as_ref().map(|parsed| parsed.instruction_index)
    }
}

impl SdkLocalnetContext {
    /// Send as an actor and return decoded diagnostics and event accessors.
    pub fn try_send(
        &mut self,
        instructions: Vec<Instruction>,
        actor: &FixtureActor,
    ) -> Result<SentTransaction, LocalnetTransactionError> {
        self.try_send_as(instructions, &actor.seed)
    }

    /// Send with a registered fee payer. Every required wallet signer must be
    /// registered; program PDAs sign through the consumer program's CPI.
    pub fn try_send_as(
        &mut self,
        instructions: Vec<Instruction>,
        fee_payer_seed: &str,
    ) -> Result<SentTransaction, LocalnetTransactionError> {
        let fee_payer = self
            .fixture
            .signers
            .iter()
            .find(|signer| signer.seed == fee_payer_seed)
            .map(|signer| parse_pubkey(&signer.pubkey))
            .transpose()
            .map_err(|error| LocalnetTransactionError::setup(error.to_string()))?
            .or_else(|| self.registered_signer_pubkey(fee_payer_seed))
            .ok_or_else(|| {
                LocalnetTransactionError::setup(format!(
                    "missing fee payer signer {fee_payer_seed}"
                ))
            })?;
        for account in instructions.iter().flat_map(|ix| &ix.accounts) {
            if account.is_signer && !self.has_signer(&account.pubkey) {
                return Err(LocalnetTransactionError::setup(format!(
                    "missing signer for {}",
                    account.pubkey
                )));
            }
        }
        let phoenix_program_id = parse_pubkey(&self.fixture.programs.phoenix_eternal)
            .map_err(|error| LocalnetTransactionError::setup(error.to_string()))?;
        let account_keys = Message::new(&instructions, Some(&fee_payer)).account_keys;
        match self.try_send_instructions_with_metadata(instructions.clone(), fee_payer_seed) {
            Ok(metadata) => {
                let executed = execution_trace(&instructions, &metadata, &account_keys);
                Ok(SentTransaction {
                    metadata,
                    instructions,
                    executed,
                    phoenix_program_id,
                })
            }
            Err(metadata) => {
                let parsed = parse_transaction_error(
                    &instructions,
                    &metadata.err,
                    Some(&metadata.meta.logs),
                );
                let name = parsed
                    .as_ref()
                    .and_then(|parsed| parsed.failure.as_ref())
                    .and_then(|failure| failure.error_name);
                let message = name.map_or_else(
                    || metadata.err.to_string(),
                    |name| format!("{name}: {}", metadata.err),
                );
                Err(LocalnetTransactionError {
                    metadata: Some(Box::new(metadata)),
                    parsed: parsed.map(Box::new),
                    message,
                })
            }
        }
    }
}
