/* The parts of the contracts the books read, exactly as OpenZeppelin's confidential contracts declare them
 * (ERC-7984, ERC7984ERC20Wrapper, BatcherConfidential; read from the compiled artifacts). */

/** Any ERC-7984 confidential token. */
export const ERC7984_ABI = [
  "event ConfidentialTransfer(address indexed from, address indexed to, bytes32 indexed amount)",
  "function confidentialBalanceOf(address account) view returns (bytes32)",
] as const;

/** A confidential wrapper over an ERC-20 (cUSDC over USDC, confidential vault shares over the vault's shares). */
export const WRAPPER_ABI = [
  ...ERC7984_ABI,
  "event UnwrapFinalized(address indexed receiver, bytes32 indexed unwrapRequestId, bytes32 encryptedAmount, uint64 cleartextAmount)",
  "function rate() view returns (uint256)",
] as const;

/** A deposit or withdrawal batcher (OpenZeppelin BatcherConfidential), as Zama's confidential vaults use them. */
export const BATCHER_ABI = [
  "event Joined(uint256 indexed batchId, address indexed account, bytes32 amount)",
  "event Quit(uint256 indexed batchId, address indexed account, bytes32 amount)",
  "event Claimed(uint256 indexed batchId, address indexed account, bytes32 amount)",
  "event BatchFinalized(uint256 indexed batchId, uint64 exchangeRate)",
  "function batchState(uint256 batchId) view returns (uint8)",
  "function currentBatchId() view returns (uint256)",
  "function deposits(uint256 batchId, address account) view returns (bytes32)",
  "function exchangeRate(uint256 batchId) view returns (uint64)",
  "function exchangeRateDecimals() pure returns (uint8)",
  "function unwrapRequestId(uint256 batchId) view returns (bytes32)",
] as const;

/** The public ERC-4626 vault under the confidential shares. */
export const ERC4626_ABI = ["function convertToAssets(uint256 shares) view returns (uint256)"] as const;

/** Zama's access list: how an owner names, and removes, a decryption delegate. */
export const ACL_ABI = [
  "function delegateForUserDecryption(address delegate, address contractAddress, uint64 expirationDate)",
  "function revokeDelegationForUserDecryption(address delegate, address contractAddress)",
] as const;
