use phoenix_rise_ix::flight::FLIGHT_PROGRAM_ID;
use phoenix_rise_ix::types::Side;
use phoenix_rise_litesvm_test::context::FlightSetupError;
use phoenix_rise_litesvm_test::{
    SdkLocalnetContext, SdkLocalnetProgram, find_sdk_localnet_program_paths,
    sdk_localnet_vm_required,
};
use solana_instruction::error::InstructionError;

#[test]
fn flight_from_extra_program_enforces_configured_cap_and_rejects_setup_mismatch() {
    let paths = find_sdk_localnet_program_paths();
    assert!(
        paths.is_some() || !sdk_localnet_vm_required(),
        "Phoenix SBF artifacts required"
    );
    let Some(mut paths) = paths else {
        return;
    };
    let flight_path = paths
        .flight
        .take()
        .expect("local Flight SBF artifact required");
    let mut exchange = SdkLocalnetContext::builder(paths)
        .extra_program(SdkLocalnetProgram::new(FLIGHT_PROGRAM_ID, flight_path))
        .flight_max_fee_cap_bps(12)
        .build()
        .unwrap();
    exchange.try_init_flight(12).unwrap();
    assert!(matches!(
        exchange.try_init_flight(100),
        Err(FlightSetupError::FeeCapMismatch {
            requested: 100,
            actual: 12
        })
    ));
    assert!(matches!(
        exchange.try_setup_flight_builder("orderbookTrader", 100, 10),
        Err(FlightSetupError::FeeCapMismatch {
            requested: 100,
            actual: 12
        })
    ));
    assert!(
        std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            exchange.init_flight(100);
        }))
        .is_err(),
        "legacy init must not silently accept a different cap"
    );
    assert!(
        std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            exchange.setup_flight_builder("orderbookTrader", 100, 10);
        }))
        .is_err(),
        "legacy setup must not silently accept a different cap"
    );
    let error = exchange
        .try_setup_flight_builder("orderbookTrader", 12, 13)
        .unwrap_err();
    let FlightSetupError::Transaction(error) = error else {
        panic!("expected on-chain cap rejection")
    };
    assert_eq!(
        error.parsed.unwrap().error,
        InstructionError::InvalidInstructionData
    );
    let builder = exchange
        .try_setup_flight_builder("orderbookTrader", 12, 12)
        .unwrap();
    let taker = exchange.actor("taker0");
    let order = exchange
        .market_order(&taker, "SOL", Side::Bid, 1.0, 151.0)
        .unwrap();
    let wrapped = exchange
        .with_builder_fee_override(&builder, order.clone(), Some(13))
        .unwrap();
    let error = exchange.try_send(vec![wrapped], &taker).unwrap_err();
    assert_eq!(
        error.parsed.unwrap().error,
        InstructionError::InvalidInstructionData
    );
    let wrapped = exchange
        .with_builder_fee_override(&builder, order, Some(12))
        .unwrap();
    exchange.try_send(vec![wrapped], &taker).unwrap();
    assert_eq!(exchange.position(&taker, "SOL").unwrap().base_lots, 100);
}
