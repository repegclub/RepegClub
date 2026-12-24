import { RpcClient } from "@goblinhunt/cosmes/client";
import { CosmwasmWasmV1QueryRawContractStateService } from "@goblinhunt/cosmes/protobufs";
import { RPC } from "./chainConfig";
import { TRUSTED_RAFFLE_FACTORIES } from "./deployment";

// The storage key of the factory's own KNOWN_RAFFLES entry for `address`
// (contracts/create-your-own-luck-factory/src/state.rs) - cw-storage-plus's
// Map layout: 2-byte namespace length, namespace, key. Read raw because no
// query exposes it.
function knownRaffleKey(address: string): Uint8Array<ArrayBuffer> {
  const namespace = "known_raffles";
  return new TextEncoder().encode(`\0${String.fromCharCode(namespace.length)}${namespace}${address}`);
}

async function isRegistered(factory: string, address: string): Promise<boolean> {
  try {
    const { data } = await RpcClient.query(RPC, CosmwasmWasmV1QueryRawContractStateService, {
      address: factory,
      queryData: knownRaffleKey(address),
    });
    return data.length > 0;
  } catch (err) {
    // cosmes throws the response's (empty) log when the key doesn't exist; a
    // query that really failed carries a message.
    if (err instanceof Error && err.message === "") return false;
    throw err;
  }
}

// Raffles are never removed from a factory's registry, so a verified address
// stays verified - this keeps the detail page's 12s poll from repeating the
// query.
const verified = new Set<string>();

// The detail page takes the raffle's address from the URL, and everything
// else it shows (type, price, denom) from that contract's own answers, so a
// lookalike someone else uploaded could ask for any payment it wants. Only
// the factory can say which raffles are really its own. Throws if a query
// fails: "couldn't check" must never count as verified.
export async function isRaffleFromTrustedFactory(address: string): Promise<boolean> {
  if (verified.has(address)) return true;
  const found = await Promise.all(TRUSTED_RAFFLE_FACTORIES.map((factory) => isRegistered(factory, address)));
  if (!found.includes(true)) return false;
  verified.add(address);
  return true;
}
