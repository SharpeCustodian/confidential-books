// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.27;

/// A local copy of Zama's first confidential vault stack (zama.org, "Private Deposits into Public DeFi", 17 Jun 2026):
/// a public ERC-4626 vault, a confidential wrapper over its share token, and a pair of OpenZeppelin batchers
/// (deposit: cUSDC -> confidential shares; withdraw: confidential shares -> cUSDC). Local chain only, for testing the
/// books of ONE depositor. The vault's yield is simulated by sending USDC straight to it.

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/interfaces/IERC20.sol";
import {ERC4626} from "@openzeppelin/contracts/token/ERC20/extensions/ERC4626.sol";
import {IERC4626} from "@openzeppelin/contracts/interfaces/IERC4626.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ZamaEthereumConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {ERC7984} from "@openzeppelin/confidential-contracts/token/ERC7984/ERC7984.sol";
import {ERC7984ERC20Wrapper} from "@openzeppelin/confidential-contracts/token/ERC7984/extensions/ERC7984ERC20Wrapper.sol";
import {BatcherConfidential} from "@openzeppelin/confidential-contracts/finance/BatcherConfidential.sol";
import {IERC7984ERC20Wrapper} from "@openzeppelin/confidential-contracts/interfaces/IERC7984ERC20Wrapper.sol";

/// Plain USDC stand-in, 6 decimals.
contract TestUSDC is ERC20 {
    constructor() ERC20("Test USD Coin", "USDC") {}

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

/// A public yield vault. Shares have 18 decimals (offset 12), like the Morpho vaults Zama's batchers route into.
contract TestYieldVault is ERC4626 {
    constructor(IERC20 asset_) ERC20("Test Prime USDC", "tpUSDC") ERC4626(asset_) {}

    function _decimalsOffset() internal pure override returns (uint8) {
        return 12;
    }
}

/// Confidential wrapper (ERC-7984 over an ERC-20). Used twice: cUSDC over USDC, and confidential shares over the vault.
contract TestConfidentialWrapper is ERC7984ERC20Wrapper, ZamaEthereumConfig {
    constructor(IERC20 underlying_, string memory name_, string memory symbol_)
        ERC7984(name_, symbol_, "")
        ERC7984ERC20Wrapper(underlying_)
    {}
}

/// Deposit batcher: confidential USDC in, confidential vault shares out. The route is Zama's five lines.
contract VaultDepositBatcher is BatcherConfidential, ZamaEthereumConfig {
    using SafeERC20 for IERC20;
    IERC4626 public immutable vault;

    constructor(IERC7984ERC20Wrapper cUsdc, IERC7984ERC20Wrapper cShares, IERC4626 vault_) BatcherConfidential(cUsdc, cShares) {
        vault = vault_;
        IERC20(vault_.asset()).forceApprove(address(vault_), type(uint256).max);
    }

    function _executeRoute(uint256, uint256 amount) internal override returns (ExecuteOutcome) {
        uint256 underlyingAmount = amount * fromToken().rate();
        try vault.deposit(underlyingAmount, address(this)) {
            return ExecuteOutcome.Complete;
        } catch {
            return ExecuteOutcome.Cancel;
        }
    }

    function routeDescription() public pure override returns (string memory) {
        return "deposit into ERC-4626 vault";
    }
}

/// Withdrawal batcher: confidential vault shares in, confidential USDC out.
contract VaultRedeemBatcher is BatcherConfidential, ZamaEthereumConfig {
    IERC4626 public immutable vault;

    constructor(IERC7984ERC20Wrapper cShares, IERC7984ERC20Wrapper cUsdc, IERC4626 vault_) BatcherConfidential(cShares, cUsdc) {
        vault = vault_;
    }

    function _executeRoute(uint256, uint256 amount) internal override returns (ExecuteOutcome) {
        uint256 shares = amount * fromToken().rate();
        try vault.redeem(shares, address(this), address(this)) {
            return ExecuteOutcome.Complete;
        } catch {
            return ExecuteOutcome.Cancel;
        }
    }

    function routeDescription() public pure override returns (string memory) {
        return "redeem from ERC-4626 vault";
    }
}
