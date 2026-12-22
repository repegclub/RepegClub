import { MsgExecuteContract } from "@goblinhunt/cosmes/client";
import type { ConnectedWallet } from "@goblinhunt/cosmes/wallet";

// Same fixed memo every other action in this app broadcasts with - see
// roundActions.ts.
const MEMO = "REPEG CLUB";

async function broadcast(wallet: ConnectedWallet, msgs: MsgExecuteContract<object>[]) {
  const res = await wallet.broadcastTxSync({ msgs, memo: MEMO });
  if (res.txResponse.code !== 0) {
    throw new Error(res.txResponse.rawLog || "Transaction failed.");
  }
  return res;
}

function execute(
  wallet: ConnectedWallet,
  contractAddress: string,
  msg: object,
  funds: { denom: string; amount: string }[] = []
) {
  return broadcast(wallet, [
    new MsgExecuteContract({ sender: wallet.address, contract: contractAddress, msg, funds }),
  ]);
}

// Native-prize raffles only. If the prize denom is the same as the USDC fee
// denom, the contract requires the fee to already be settled via a separate
// payServiceFee call first (can't tell prize and fee apart in a single
// attached coin of the same denom) - the caller is responsible for calling
// payServiceFee first in that case, this only sends the prize coin then.
export function depositPrize(
  wallet: ConnectedWallet,
  contractAddress: string,
  prizeDenom: string,
  prizeAmount: string,
  usdcDenom: string,
  feeAmountUsdc: string,
  feeAlreadyPaid: boolean
) {
  const funds =
    feeAlreadyPaid || prizeDenom === usdcDenom
      ? [{ denom: prizeDenom, amount: prizeAmount }]
      : [
          { denom: prizeDenom, amount: prizeAmount },
          { denom: usdcDenom, amount: feeAmountUsdc },
        ].sort((a, b) => a.denom.localeCompare(b.denom));
  return execute(wallet, contractAddress, { deposit_prize: {} }, funds);
}

// Only needed ahead of depositPrize when the prize denom is the USDC fee
// denom itself - see depositPrize above.
export function payServiceFee(
  wallet: ConnectedWallet,
  contractAddress: string,
  usdcDenom: string,
  feeAmountUsdc: string
) {
  return execute(wallet, contractAddress, { pay_service_fee: {} }, [
    { denom: usdcDenom, amount: feeAmountUsdc },
  ]);
}

export function buyTicket(
  wallet: ConnectedWallet,
  contractAddress: string,
  ticketDenom: string,
  ticketPriceAmount: string
) {
  // A free Airdrop (ticket_price "0") must attach no funds at all - the bank
  // module rejects a Coin with a zero amount outright ("amount is not
  // positive"), before the tx ever reaches the contract.
  const funds = ticketPriceAmount === "0" ? [] : [{ denom: ticketDenom, amount: ticketPriceAmount }];
  return execute(wallet, contractAddress, { buy_ticket: {} }, funds);
}

// Buys `quantity` tickets in a single signature: the contract's BuyTicket
// only ever registers one ticket per call (no quantity field), but a single
// broadcast transaction can carry any number of messages, each executed in
// order against the state the previous one left - Keplr signs the whole
// batch once instead of once per ticket. Atomic like any other transaction:
// if a later ticket in the batch would fail (e.g. it would exceed the
// per-wallet cap, or the raffle sells out partway through), the entire
// batch reverts rather than buying a partial amount - the caller is
// expected to keep `quantity` within the wallet's own remaining cap to
// avoid that (see maxTicketsPerWallet in the raffle detail page).
export function buyTickets(
  wallet: ConnectedWallet,
  contractAddress: string,
  ticketDenom: string,
  ticketPriceAmount: string,
  quantity: number
) {
  // See buyTicket's own comment - a zero-amount Coin is rejected by the
  // bank module before the tx reaches the contract.
  const funds = ticketPriceAmount === "0" ? [] : [{ denom: ticketDenom, amount: ticketPriceAmount }];
  const msgs = Array.from(
    { length: quantity },
    () =>
      new MsgExecuteContract({
        sender: wallet.address,
        contract: contractAddress,
        msg: { buy_ticket: {} },
        funds,
      })
  );
  return broadcast(wallet, msgs);
}

// Self-service refund for the caller's own tickets, only while the raffle
// hasn't reached min_players yet - the contract rejects clearly
// (NoTicketsToWithdraw) if the caller never bought any, so this is safe to
// expose to any connected wallet without knowing its ticket count upfront.
export function withdrawTicket(wallet: ConnectedWallet, contractAddress: string) {
  return execute(wallet, contractAddress, { withdraw_ticket: {} });
}

export function closeRound(wallet: ConnectedWallet, contractAddress: string) {
  return execute(wallet, contractAddress, { close_round: {} });
}

// 3-phase expiration for a Closed raffle that has gone unrevealed too long -
// same v9 outage safety net as wheel-manager/weekly-round's matching actions
// (see roundActions.ts), raffle-scoped (no id needed, one raffle per
// contract instance).
export function requestExpireClosedRaffle(wallet: ConnectedWallet, contractAddress: string) {
  return execute(wallet, contractAddress, { request_expire_closed_raffle: {} });
}

export function finalizeExpireClosedRaffle(wallet: ConnectedWallet, contractAddress: string) {
  return execute(wallet, contractAddress, { finalize_expire_closed_raffle: {} });
}

export function claimExpiredRaffle(wallet: ConnectedWallet, contractAddress: string) {
  return execute(wallet, contractAddress, { claim_expired_raffle: {} });
}

export function claimAirdropShare(wallet: ConnectedWallet, contractAddress: string) {
  return execute(wallet, contractAddress, { claim_airdrop_share: {} });
}

export function reclaimUnclaimed(wallet: ConnectedWallet, contractAddress: string) {
  return execute(wallet, contractAddress, { reclaim_unclaimed: {} });
}

export function cancelRaffle(wallet: ConnectedWallet, contractAddress: string) {
  return execute(wallet, contractAddress, { cancel_raffle: {} });
}

// Permissionless safety net if the raffle never reached min_players within
// the contract's fixed max age (MAX_RAFFLE_AGE_SECONDS, 60 days - not a
// per-raffle field since the 2026-08-20 soft-close redesign).
export function expireRaffle(wallet: ConnectedWallet, contractAddress: string) {
  return execute(wallet, contractAddress, { expire_raffle: {} });
}

// Permissionless retry for any winner(s) whose payout SubMsg reply came back
// Err (an honest prize-token transfer failure, not a fund lock - see
// execute.rs's own doc comment on RetryPrizePayout). Round-10 audit fix
// (Opus): this action existed on-chain since round 1 but had no frontend or
// script client at all - RaffleDetailPage.tsx's "payout pending, check back
// shortly" copy implied something would eventually resolve it, but nothing
// in the product ever broadcast this message.
export function retryPrizePayout(wallet: ConnectedWallet, contractAddress: string) {
  return execute(wallet, contractAddress, { retry_prize_payout: {} });
}

// Permissionless retry of a cancelled raffle's prize refund to the creator,
// when the one sent at cancellation failed (audit finding C072).
export function retryCancelPrizeRefund(wallet: ConnectedWallet, contractAddress: string) {
  return execute(wallet, contractAddress, { retry_cancel_prize_refund: {} });
}
