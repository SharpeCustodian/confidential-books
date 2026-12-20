// A test confidential stablecoin for the books (local devnode only), in the shape of USDCx and USAD on Aleo's mainnet.
// Every balance is a private record encrypted to its owner; a payment consumes a record and returns two: the change to the
// sender, the payment to the recipient. Beside them a payment leaves a copy for an investigator, with its amount, and can be
// made with a credential, which has none. Minting is by the issuer, the amount in the open. Like Aleo's token registry, it
// holds more than one token: each record names its own.
program books_token.aleo {
    record Token {
        owner: address,
        amount: u128,
        token_id: field,
    }
    record ComplianceRecord {
        owner: address,
        amount: u128,
        sender: address,
        recipient: address,
    }
    record Credentials {
        owner: address,
        freeze_list_root: field,
    }

    @noupgrade
    constructor() {}

    fn mint_private(receiver: address, public amount: u128, public token_id: field) -> Token {
        assert_eq(std::ctx::caller(), aleo1rhgdu77hgyqd3xjj8ucu3jj9r2krwz6mnzyd80gncr5fxcwlh5rsvzp9px);
        return Token { owner: receiver, amount: amount, token_id: token_id };
    }

    fn transfer_private(token: Token, to: address, amount: u128) -> (Token, Token) {
        let difference: u128 = token.amount - amount;
        let remaining: Token = Token { owner: token.owner, amount: difference, token_id: token.token_id };
        let transferred: Token = Token { owner: to, amount: amount, token_id: token.token_id };
        return (remaining, transferred);
    }

    fn get_credentials() -> Credentials {
        return Credentials { owner: std::ctx::signer(), freeze_list_root: 1field };
    }

    fn transfer_private_with_creds(to: address, amount: u128, token: Token, credentials: Credentials) -> (ComplianceRecord, Token, Token, Credentials) {
        let copy: ComplianceRecord = ComplianceRecord { owner: aleo1rhgdu77hgyqd3xjj8ucu3jj9r2krwz6mnzyd80gncr5fxcwlh5rsvzp9px, amount: amount, sender: token.owner, recipient: to };
        let remaining: Token = Token { owner: token.owner, amount: token.amount - amount, token_id: token.token_id };
        let transferred: Token = Token { owner: to, amount: amount, token_id: token.token_id };
        let again: Credentials = Credentials { owner: credentials.owner, freeze_list_root: credentials.freeze_list_root };
        return (copy, remaining, transferred, again);
    }

    // the account's records made one, and one made two: nothing is paid
    fn join(first: Token, second: Token) -> Token {
        assert_eq(first.token_id, second.token_id);
        return Token { owner: first.owner, amount: first.amount + second.amount, token_id: first.token_id };
    }
    fn split(token: Token, amount: u128) -> (Token, Token) {
        let one: Token = Token { owner: token.owner, amount: amount, token_id: token.token_id };
        let rest: Token = Token { owner: token.owner, amount: token.amount - amount, token_id: token.token_id };
        return (one, rest);
    }

    // out of the private balance, the amount in the open (the public balances themselves are left out)
    fn transfer_private_to_public(public to: address, public amount: u128, token: Token) -> Token {
        return Token { owner: token.owner, amount: token.amount - amount, token_id: token.token_id };
    }
    fn burn_private(token: Token, public amount: u128) -> Token {
        return Token { owner: token.owner, amount: token.amount - amount, token_id: token.token_id };
    }
    // and into it
    fn transfer_public_to_private(to: address, public amount: u128, public token_id: field) -> Token {
        return Token { owner: to, amount: amount, token_id: token_id };
    }
}
