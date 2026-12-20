/* Hardhat setup for the tests and the Sepolia example. Adapted from Zama's fhevm-hardhat-template
 * (https://github.com/zama-ai/fhevm-hardhat-template, BSD-3-Clause-Clear: see LICENSE-zama-template).
 *
 * Local tests run on the fhEVM mock (encryption simulated; the access rules and decryption flow are the real code).
 * Sepolia needs SEPOLIA_RPC_URL (an archive endpoint for state history) and SEPOLIA_MNEMONIC_FILE (test keys only). */
import "@fhevm/hardhat-plugin";
import "@nomicfoundation/hardhat-chai-matchers";
import "@nomicfoundation/hardhat-ethers";
import "@typechain/hardhat";
import type { HardhatUserConfig } from "hardhat/config";
import * as fs from "fs";

const TEST_MNEMONIC = "test test test test test test test test test test test junk";
const file = process.env.SEPOLIA_MNEMONIC_FILE;
const SEPOLIA_MNEMONIC = file && fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim() : TEST_MNEMONIC;

const config: HardhatUserConfig = {
  defaultNetwork: "hardhat",
  networks: {
    hardhat: { accounts: { mnemonic: TEST_MNEMONIC }, chainId: 31337 },
    sepolia: {
      accounts: { mnemonic: SEPOLIA_MNEMONIC, path: "m/44'/60'/0'/0/", count: 10 },
      chainId: 11155111,
      url: process.env.SEPOLIA_RPC_URL ?? "https://ethereum-sepolia-rpc.publicnode.com",
    },
  },
  paths: { artifacts: "./artifacts", cache: "./cache", sources: "./contracts", tests: "./test/books" },
  solidity: {
    version: "0.8.27",
    settings: { metadata: { bytecodeHash: "none" }, optimizer: { enabled: true, runs: 800 }, evmVersion: "cancun" },
  },
  typechain: { outDir: "types", target: "ethers-v6" },
};

export default config;
