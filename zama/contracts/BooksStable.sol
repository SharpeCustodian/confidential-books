// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

import {FHE, euint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaEthereumConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {ERC7984} from "@openzeppelin/confidential-contracts/token/ERC7984/ERC7984.sol";

/// @title A test confidential stablecoin for the books (local chain only)
/// @notice OpenZeppelin's ERC-7984: balances and transfer amounts are encrypted. Minting is in the open (a public
/// amount), as funding arrives from a bank or an exchange; every transfer after it is confidential.
contract BooksStable is ERC7984, ZamaEthereumConfig {
    address public immutable issuer;

    constructor() ERC7984("Books Test Dollar", "BTD", "") {
        issuer = msg.sender;
    }

    function mint(address to, uint64 amount) external {
        require(msg.sender == issuer, "issuer only");
        _mint(to, FHE.asEuint64(amount));
    }
}
