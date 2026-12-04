use phoenix_rise_accounts::pda::derive_permission_address;
use phoenix_rise_accounts::permission::PermissionAccount;
use phoenix_rise_ix::admin::{ExchangeAdminBuilder, PermissionConfig};
use phoenix_rise_litesvm_test::{
    SdkLocalnetContext, find_sdk_localnet_program_paths, parse_pubkey, sdk_localnet_vm_required,
};

#[test]
fn permission_rent_payer_can_differ_from_transaction_fee_payer() {
    let paths = find_sdk_localnet_program_paths();
    assert!(
        paths.is_some() || !sdk_localnet_vm_required(),
        "protocol SBF artifacts required"
    );
    let Some(paths) = paths else {
        return;
    };
    let mut exchange = SdkLocalnetContext::builder(paths).build().unwrap();
    let fee_payer = exchange.actor("taker0");
    let rent_payer = exchange.add_signer("permission-rent-payer", 1_000_000_000);
    let user = exchange.add_signer("permission-user", 1_000_000);
    let authority = exchange.signer_pubkey("payer");
    let program = parse_pubkey(&exchange.fixture.programs.phoenix_eternal).unwrap();
    let permission_key = derive_permission_address(&program, &authority, &user);
    let admin = ExchangeAdminBuilder::new(authority);
    let before_rent_payer = exchange.svm.get_account(&rent_payer).unwrap().lamports;
    exchange
        .try_send(
            vec![admin.create_permission(rent_payer, user).unwrap().into()],
            &fee_payer,
        )
        .unwrap();
    let permission = exchange.svm.get_account(&permission_key).unwrap();
    assert_eq!(
        before_rent_payer - exchange.svm.get_account(&rent_payer).unwrap().lamports,
        permission.lamports
    );
    exchange
        .try_send(
            vec![
                admin
                    .set_permission(
                        user,
                        PermissionConfig {
                            permission: 1,
                            ..PermissionConfig::default()
                        },
                    )
                    .unwrap()
                    .into(),
            ],
            &fee_payer,
        )
        .unwrap();
    let account = exchange.account_data(&permission_key);
    assert_eq!(
        PermissionAccount::try_from_account_bytes(&account)
            .unwrap()
            .permission_bits(),
        1
    );
    exchange
        .try_send(
            vec![admin.revoke_permission(authority, user, 1).unwrap().into()],
            &fee_payer,
        )
        .unwrap();
    let account = exchange.account_data(&permission_key);
    assert_eq!(
        PermissionAccount::try_from_account_bytes(&account)
            .unwrap()
            .permission_bits(),
        0
    );
}
