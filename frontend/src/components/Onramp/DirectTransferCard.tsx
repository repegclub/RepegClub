import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useSearchParams } from "react-router-dom";
import { WalletProviderPopover } from "../Wallet/WalletProviderPopover";
import { useCosmosWallet } from "../../hooks/useCosmosWallet";
import { useBalance } from "../../hooks/useBalance";
import { useCw20Balance } from "../../hooks/useCw20Balance";
import { useCopyable } from "../../hooks/useCopyable";
import { useHyperlaneGasFee } from "../../hooks/useHyperlaneGasFee";
import {
  HyperlaneGasQuoteStaleError,
  isValidEvmAddress,
  isValidNobleAddress,
  isValidSolanaAddress,
  isValidTerraClassicAddress,
  sendDirectToTerraClassic,
  sendOutViaHyperlane,
  sendUsdcOutToNoble,
  TxOutcomeUnknownError,
} from "../../lib/onrampActions";
import { quoteHyperlaneGasFee } from "../../lib/queryHyperlaneGas";
import { WALLET_PROVIDERS } from "../../lib/walletProviders";
import { EvmInboundForm } from "./EvmInboundForm";
import {
  DIRECT_ORIGIN_CHAINS,
  HIDDEN_ASSET_PREVIEW_PARAM,
  HYPERLANE_DESTINATIONS,
  HYPERLANE_PAUSED,
  HYPERLANE_TERRA_CLASSIC_WARP,
  SEND_DESTINATIONS,
  TERRA_CLASSIC_MAINNET,
  availableHyperlaneAssets,
  displayToMicro,
  getDirectFeeSplit,
  microToDisplay,
  type DirectOriginAsset,
  type DirectOriginChain,
  type HyperlaneAsset,
  type HyperlaneDestination,
  type IbcSendDestination,
  type SendDestination,
} from "../../lib/onrampConfig";

function truncate(address: string): string {
  return `${address.slice(0, 10)}...${address.slice(-4)}`;
}

// Noble/Cosmos Hub/Osmosis sign themselves (see onrampActions.ts) and are
// the only origins offered here. Ethereum/Arbitrum/Base via the embedded
// Skip Go widget ("Other chains" tab) were pulled 2026-08-18: the widget's
// default API proxy (go.skip.build/api/skip) returns no
// access-control-allow-origin header for repegclub.com (confirmed live,
// both in-browser - "Failed to fetch... blocked by CORS policy" - and via
// curl comparing its preflight response against api.skip.build's, which
// DOES send `access-control-allow-origin: *` and is what the direct
// origins below call). Skip's own docs require reaching out on Discord to
// get a domain whitelisted for the widget's endpoint - not something
// fixable from this project's code. Not a loss in practice: EVM origins
// never reliably collected the 0.2% fee either (chainIdsToAffiliates only
// fires on an actual swap, and Ethereum/Arbitrum/Base -> Noble via CCTP is
// a pure bridge, no swap, same root cause already documented for Noble
// itself). Config for this path (ONRAMP_SOURCE_CHAINS, ONRAMP_FILTER,
// ONRAMP_DEFAULT_ROUTE, ONRAMP_THEME, the EVM entries in
// ONRAMP_CHAIN_AFFILIATES) is left in onrampConfig.ts, not deleted -
// restoring this tab once a whitelist comes through should just mean
// bringing the <Widget> branch back, not rebuilding the config.
// "Bring USDC" (DirectOriginForm, Noble/Cosmos Hub/Osmosis -> Terra
// Classic) and "Send assets" (DirectOutboundForm, Terra Classic ->
// BSC/Ethereum/Solana via Hyperlane) are opposite directions sharing one
// widget (product decision, 2026-09-02: stays one tool with more options,
// not two pages). First tried as one flat row of 6 chain tabs - found live
// that a user testing it couldn't tell "bring in" from "send out" from tab
// labels alone (Noble/BSC read the same at a glance, direction only
// legible by reading the paragraph below). Fixed by making direction its
// own explicit choice (the mode switch below), with which-chain as a
// second, nested choice underneath it - not by relabeling the tabs, which
// wouldn't have fixed the same-glance problem.
type Mode = "bring" | "send";

type BringTab =
  | { kind: "cosmos"; key: string; label: string; chain: DirectOriginChain }
  | { kind: "evm"; key: string; label: string; destination: HyperlaneDestination };

// A stable identifier for a SendDestination tab - HyperlaneDestination and
// IbcSendDestination don't share a field that's both unique and always
// present (domain means nothing for the IBC leg, chainId means nothing for
// Hyperlane's EVM/Solana entries).
function sendDestinationKey(destination: SendDestination): string | number {
  return destination.kind === "ibc" ? destination.chainId : destination.domain;
}

export function DirectTransferCard() {
  const { t } = useTranslation();
  const [mode, setMode] = useState<Mode>("bring");
  // Each mode remembers its own last-picked chain independently (2 separate
  // state slots, not 1 shared "selected tab") - switching modes and back
  // shouldn't reset which chain was chosen. The "bring" slot is
  // selectedBringKey below.
  const [selectedDestination, setSelectedDestination] = useState<SendDestination>(SEND_DESTINATIONS[0]);
  // Lifted up here (not local to DirectOriginForm) so it survives
  // switching between the Noble/Cosmos Hub/Osmosis tabs - the destination
  // is the same address no matter which origin tab is active, the user
  // shouldn't have to paste it again per tab. Pasted, not derived - see
  // isValidTerraClassicAddress in onrampActions.ts for why.
  const [terraClassicAddressInput, setTerraClassicAddressInput] = useState("");
  const terraClassicAddressValid = isValidTerraClassicAddress(terraClassicAddressInput);
  // Hidden assets unlocked via ?preview=<symbol> (onrampConfig.ts's
  // HIDDEN_HYPERLANE_ASSETS), shared by both directions. Read once at
  // mount, not reactively, so the picker can't drop the selected asset out
  // from under an in-progress form.
  const [searchParams] = useSearchParams();
  const [previewAssets] = useState(
    () => new Set(searchParams.getAll(HIDDEN_ASSET_PREVIEW_PARAM).map((v) => v.trim().toUpperCase()))
  );
  // "Bring in" tabs: the Cosmos origins (USDC/ATOM/OSMO, signed with a
  // Cosmos wallet) followed by the EVM Hyperlane chains (LUNC/USTC/TERRA
  // coming back, signed with an EVM wallet). Solana stays send-only for now
  // (stage 2, see project notes).
  const bringTabs: BringTab[] = [
    ...DIRECT_ORIGIN_CHAINS.map((chain): BringTab => ({ kind: "cosmos", key: chain.chainId, label: chain.label, chain })),
    ...HYPERLANE_DESTINATIONS.filter((d) => d.kind === "evm").map(
      (destination): BringTab => ({ kind: "evm", key: `evm-${destination.domain}`, label: destination.label, destination })
    ),
  ];
  const [selectedBringKey, setSelectedBringKey] = useState(bringTabs[0].key);
  const selectedBring = bringTabs.find((tab) => tab.key === selectedBringKey) ?? bringTabs[0];

  return (
    <div className="onramp-tool-panel pixel-stepped-corners">
      <div className="onramp-mode-switch" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={mode === "bring"}
          className={"onramp-mode-btn" + (mode === "bring" ? " onramp-mode-btn-active" : "")}
          onClick={() => setMode("bring")}
        >
          {t("onramp.modeBring")}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={mode === "send"}
          className={"onramp-mode-btn" + (mode === "send" ? " onramp-mode-btn-active" : "")}
          onClick={() => setMode("send")}
        >
          {t("onramp.modeSend")}
        </button>
      </div>

      {mode === "bring" ? (
        <>
          <div className="onramp-tabs" role="tablist">
            {bringTabs.map((tab, index) => (
              <button
                key={tab.key}
                type="button"
                role="tab"
                aria-selected={selectedBring.key === tab.key}
                // onramp-tab-cN: which of the 3 established accent colors
                // (green/blue/crimson) this tab turns into once picked -
                // stays plain gray otherwise, see
                // .onramp-tab-active.onramp-tab-cN in onramp.css.
                className={`onramp-tab onramp-tab-c${index}` + (selectedBring.key === tab.key ? " onramp-tab-active" : "")}
                onClick={() => setSelectedBringKey(tab.key)}
              >
                {tab.label}
              </button>
            ))}
          </div>
          {selectedBring.kind === "cosmos" ? (
            <DirectOriginForm
              key={selectedBring.key}
              chain={selectedBring.chain}
              terraClassicAddressInput={terraClassicAddressInput}
              onTerraClassicAddressInputChange={setTerraClassicAddressInput}
              terraClassicAddress={terraClassicAddressValid ? terraClassicAddressInput : null}
            />
          ) : HYPERLANE_PAUSED ? (
            <HyperlanePausedNotice />
          ) : (
            <EvmInboundForm
              key={selectedBring.key}
              origin={selectedBring.destination}
              previewAssets={previewAssets}
              terraClassicAddressInput={terraClassicAddressInput}
              onTerraClassicAddressInputChange={setTerraClassicAddressInput}
              terraClassicAddress={terraClassicAddressValid ? terraClassicAddressInput : null}
            />
          )}
        </>
      ) : (
        <>
          <div className="onramp-tabs" role="tablist">
            {SEND_DESTINATIONS.map((dest, index) => (
              <button
                key={sendDestinationKey(dest)}
                type="button"
                role="tab"
                aria-selected={sendDestinationKey(selectedDestination) === sendDestinationKey(dest)}
                className={
                  `onramp-tab onramp-tab-c${index}` +
                  (sendDestinationKey(selectedDestination) === sendDestinationKey(dest) ? " onramp-tab-active" : "")
                }
                onClick={() => setSelectedDestination(dest)}
              >
                {dest.label}
              </button>
            ))}
          </div>
          {selectedDestination.kind === "ibc" ? (
            <DirectOutboundIbcForm key={`out-${selectedDestination.chainId}`} destination={selectedDestination} />
          ) : HYPERLANE_PAUSED ? (
            <HyperlanePausedNotice />
          ) : (
            <DirectOutboundForm
              key={`out-${selectedDestination.domain}`}
              destination={selectedDestination}
              previewAssets={previewAssets}
            />
          )}
        </>
      )}
    </div>
  );
}

function HyperlanePausedNotice() {
  const { t } = useTranslation();
  return (
    <div role="status">
      <p className="onramp-error-text">{t("onramp.hyperlanePaused.title")}</p>
      <p className="onramp-panel-desc">{t("onramp.hyperlanePaused.body")}</p>
    </div>
  );
}

function DirectOriginForm({
  chain,
  terraClassicAddressInput,
  onTerraClassicAddressInputChange,
  terraClassicAddress,
}: {
  chain: DirectOriginChain;
  terraClassicAddressInput: string;
  onTerraClassicAddressInputChange: (value: string) => void;
  terraClassicAddress: string | null;
}) {
  const { t } = useTranslation();
  const { state: walletState, connect, disconnect } = useCosmosWallet(chain);
  const [providerMenuOpen, setProviderMenuOpen] = useState(false);
  const connectBtnRef = useRef<HTMLButtonElement>(null);
  const address = walletState.status === "connected" ? walletState.address : null;
  const destAddressInvalid = terraClassicAddressInput !== "" && terraClassicAddress === null;
  // Noble only ever has one asset (its native token already is USDC).
  // Cosmos Hub/Osmosis each offer their native token or USDC already
  // sitting on that chain - same direct-transfer mechanism either way
  // (onrampActions.ts doesn't care whether a swap is involved), just a
  // different source denom.
  const [asset, setAsset] = useState<DirectOriginAsset>(chain.assets[0]);
  const balance = useBalance(address, asset.denom, chain.lcd);
  // Only meaningfully different from `balance` above when the selected
  // asset ISN'T the chain's own gas denom (USDC on Cosmos Hub/Osmosis,
  // sending their native ATOM/OSMO instead) - gas for that tx still comes
  // out of the native token, which the asset balance above says nothing
  // about. Without this, the wallet could hold plenty of USDC and still
  // have the signed tx fail at broadcast for lack of gas (found in
  // review, 2026-08-17).
  const gasIsSameDenom = asset.denom === chain.gasPrice.denom;
  const gasBalance = useBalance(gasIsSameDenom ? null : address, chain.gasPrice.denom, chain.lcd);
  const hasGasForFee =
    gasIsSameDenom || (gasBalance.status === "loaded" && BigInt(gasBalance.amount) >= chain.maxGasReserve);
  const [amountInput, setAmountInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [txHash, setTxHash] = useState<string | null>(null);
  // Set instead of a normal retryable error when broadcastTxSync itself
  // throws a TypeError (see handleSend below) - that can mean the tx never
  // reached the chain, but it can also mean it DID land and only the
  // response parsing afterward failed, which this project can't tell
  // apart from here. Blocks Send until the user explicitly acknowledges
  // they've checked their wallet/an explorer first, instead of silently
  // re-enabling retry and risking a duplicate transfer + duplicate fee
  // (found in review, 2026-08-17).
  const [outcomeUnknown, setOutcomeUnknown] = useState(false);

  const amountNumber = Number(amountInput);
  // Comparing in raw integer micro-units (not the rounded display string)
  // against the raw balance - a display-rounded amount can round up past
  // what's actually available.
  const amountRaw = displayToMicro(amountNumber);
  const amountValid =
    Number.isFinite(amountNumber) &&
    amountNumber > 0 &&
    // A tiny-enough display amount rounds down to 0n in displayToMicro
    // (e.g. under 0.0000005) while amountNumber > 0 above still passes -
    // checked separately so a dust input can't slip through as a
    // zero-value transfer (found in review, 2026-08-17).
    amountRaw > 0n &&
    balance.status === "loaded" &&
    amountRaw <= BigInt(balance.amount) &&
    // When the asset being sent IS the gas denom, hasGasForFee above is
    // always true regardless of amount - it only checks the SEPARATE gas
    // balance, which doesn't apply here. The Max button already reserves
    // maxGasReserve (see handleMax), but a manually typed amount equal to
    // the full balance wasn't checked the same way, and would pass
    // validation only to fail at broadcast for lack of gas (found in
    // review, 2026-08-17).
    (!gasIsSameDenom || amountRaw + chain.maxGasReserve <= BigInt(balance.amount)) &&
    hasGasForFee &&
    terraClassicAddress !== null;
  const { transferAmount, treasuryAmount, feeKeeperAmount } = getDirectFeeSplit(chain.chainId, amountRaw);

  function handleAssetChange(denom: string) {
    const next = chain.assets.find((a) => a.denom === denom);
    if (!next) return;
    setAsset(next);
    setAmountInput("");
    setTxHash(null);
    setError(null);
    setOutcomeUnknown(false);
  }

  function handleMax() {
    if (balance.status !== "loaded") return;
    const raw = BigInt(balance.amount);
    // Only reserve gas headroom when the asset being sent IS the chain's
    // gas denom - a USDC balance on Cosmos Hub/Osmosis doesn't need any
    // of itself held back for gas (gas comes out of ATOM/OSMO instead).
    const reserve = asset.denom === chain.gasPrice.denom ? chain.maxGasReserve : 0n;
    const max = raw > reserve ? raw - reserve : 0n;
    setAmountInput(microToDisplay(max).toString());
  }

  async function handleSend() {
    if (walletState.status !== "connected" || !amountValid || !terraClassicAddress) return;
    setBusy(true);
    setError(null);
    try {
      const result = await sendDirectToTerraClassic(
        walletState.wallet,
        chain,
        asset,
        amountRaw,
        terraClassicAddress
      );
      setTxHash(result.res.txResponse.txhash);
      setAmountInput("");
      balance.refetch();
    } catch (err) {
      // TypeError is-an Error, so it used to fall through to err.message
      // below and surface cosmes' raw "Cannot destructure property 'code'
      // of ... as it is undefined" (RpcClient.js) straight to the user -
      // that's what a flaky public RPC's malformed broadcast_tx_sync
      // response looks like from here, not a real message meant for
      // display (found in review, 2026-08-16). That first sighting was
      // confirmed live to be pre-broadcast, but a TypeError here can't be
      // told apart in general from the tx actually landing and only the
      // response parsing afterward failing - so this no longer treats it
      // as a plain retryable network error (found in review, 2026-08-17).
      // Every deliberate throw in this file/onrampActions.ts is a plain
      // Error, so this still shows the real reason for anything we threw
      // on purpose.
      if (err instanceof TypeError) {
        console.error(err);
        setOutcomeUnknown(true);
      } else {
        setError(err instanceof Error ? err.message : t("onramp.direct.sendFailed"));
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="onramp-panel">
      <p className="onramp-panel-desc">{t("onramp.direct.desc", { chain: chain.label })}</p>

      {chain.assets.length > 1 && (
        <select
          className="onramp-asset-select"
          value={asset.denom}
          onChange={(e) => handleAssetChange(e.target.value)}
          aria-label={t("onramp.direct.assetSelectLabel")}
        >
          {chain.assets.map((a) => (
            <option key={a.denom} value={a.denom}>
              {a.symbol}
            </option>
          ))}
        </select>
      )}

      {walletState.status === "connected" ? (
        <div className="onramp-wallet-row">
          <span className="onramp-wallet-dot" />
          <span className="onramp-wallet-address">{truncate(walletState.address)}</span>
          <button className="onramp-ghost-btn" onClick={disconnect}>
            {t("wallet.disconnect")}
          </button>
        </div>
      ) : walletState.status === "error" ? (
        (() => {
          const provider = WALLET_PROVIDERS.find((p) => p.id === walletState.providerId)!;
          return (
            <div className="onramp-wallet-row onramp-wallet-row-error">
              <span className="onramp-error-text">
                {t(`wallet.${walletState.kind}`, { provider: provider.name })}
              </span>
              {walletState.kind === "notInstalled" ? (
                <a className="onramp-main-btn" href={provider.installUrl} target="_blank" rel="noreferrer">
                  {t("wallet.install", { provider: provider.name })}
                </a>
              ) : (
                <button
                  className="onramp-main-btn"
                  onClick={() => connect(walletState.providerId, walletState.type)}
                >
                  {t("wallet.retry")}
                </button>
              )}
              {/* Without this, a rejected/failed attempt only offers Retry
                  on the SAME provider - no way back to the picker short of
                  reloading the page (found live, 2026-08-19). */}
              <button className="onramp-ghost-btn" onClick={disconnect}>
                {t("wallet.chooseAnother")}
              </button>
            </div>
          );
        })()
      ) : (
        <>
          <button
            ref={connectBtnRef}
            className="onramp-main-btn"
            onClick={() => setProviderMenuOpen((open) => !open)}
            disabled={walletState.status === "connecting"}
            aria-haspopup="menu"
            aria-expanded={providerMenuOpen}
          >
            {walletState.status === "connecting"
              ? t("wallet.connecting")
              : t("onramp.direct.connectButton", { chain: chain.label })}
          </button>
          {providerMenuOpen && (
            <WalletProviderPopover
              anchorRef={connectBtnRef}
              onClose={() => setProviderMenuOpen(false)}
              onSelect={(providerId, type) => {
                setProviderMenuOpen(false);
                connect(providerId, type);
              }}
            />
          )}
        </>
      )}

      {walletState.status === "connected" && (
        <>
          {balance.status === "loaded" && (
            <p className="onramp-balance-note">
              {asset.symbol === "USDC"
                ? t("onramp.direct.balanceUsdc", {
                    amount: microToDisplay(BigInt(balance.amount)).toFixed(2),
                    chain: chain.label,
                  })
                : t("onramp.direct.balance", {
                    amount: microToDisplay(BigInt(balance.amount)).toFixed(2),
                    symbol: asset.symbol,
                  })}
            </p>
          )}
          <label className="onramp-field-label" htmlFor={`direct-amount-${chain.chainId}`}>
            {t("onramp.direct.amountLabel")}
          </label>
          <div className="onramp-input-row">
            <div className="onramp-input-wrap">
              <input
                id={`direct-amount-${chain.chainId}`}
                type="number"
                min={0}
                step="0.01"
                value={amountInput}
                onChange={(e) => {
                  setAmountInput(e.target.value);
                  setTxHash(null);
                }}
                className="onramp-input"
              />
              <span className="onramp-input-unit">{asset.symbol}</span>
            </div>
            {balance.status === "loaded" && (
              <button type="button" className="onramp-ghost-btn" onClick={handleMax}>
                {t("wheel.redeemMax")}
              </button>
            )}
          </div>

          <label className="onramp-field-label" htmlFor={`direct-address-${chain.chainId}`}>
            {t("onramp.direct.destAddressLabel")}
          </label>
          <div className={"onramp-input-wrap" + (destAddressInvalid ? " onramp-dest-input-invalid" : "")}>
            <input
              id={`direct-address-${chain.chainId}`}
              type="text"
              placeholder={t("onramp.direct.destAddressPlaceholder")}
              value={terraClassicAddressInput}
              onChange={(e) => onTerraClassicAddressInputChange(e.target.value.trim())}
              className="onramp-input"
            />
          </div>
          {destAddressInvalid ? (
            <p className="onramp-error-text">{t("onramp.direct.destAddressInvalid")}</p>
          ) : (
            <p className="onramp-dest-warning">{t("onramp.direct.destAddressWarning")}</p>
          )}

          {!gasIsSameDenom && gasBalance.status === "loaded" && !hasGasForFee && (
            <p className="onramp-error-text">
              {t("onramp.direct.gasNeeded", { symbol: chain.assets[0].symbol })}
            </p>
          )}

          {amountValid && (
            <p className="onramp-breakdown">
              {t("onramp.direct.breakdown", {
                fee: microToDisplay(treasuryAmount + feeKeeperAmount).toFixed(4),
                symbol: asset.symbol,
                send: microToDisplay(transferAmount).toFixed(2),
                address: terraClassicAddress ? truncate(terraClassicAddress) : "",
              })}
            </p>
          )}

          <button
            className="onramp-main-btn onramp-send-btn"
            onClick={handleSend}
            disabled={busy || !amountValid || outcomeUnknown}
          >
            {busy ? t("onramp.direct.sending") : t("onramp.direct.sendButton")}
          </button>
          {error && <p className="onramp-error-text">{error}</p>}
          {outcomeUnknown && (
            <div className="onramp-outcome-unknown">
              <p className="onramp-error-text">{t("onramp.direct.outcomeUnknown")}</p>
              <button
                type="button"
                className="onramp-ghost-btn"
                onClick={() => {
                  setOutcomeUnknown(false);
                  balance.refetch();
                }}
              >
                {t("onramp.direct.outcomeUnknownAck")}
              </button>
            </div>
          )}
          {txHash && <p className="onramp-success-text">{t("onramp.direct.sent", { hash: txHash })}</p>}
        </>
      )}
    </div>
  );
}

// USDC leaving Terra Classic back to Noble via a plain IBC transfer -
// mirrors DirectOriginForm above (reversed), not DirectOutboundForm below:
// there's no Hyperlane gas quote here at all, just the ordinary Cosmos tx
// gas reserve (chain.maxGasReserve), same math as DirectOriginForm's
// Cosmos Hub/Osmosis USDC path (asset denom is never the gas denom, so
// gasIsSameDenom is always false here). Added 2026-09-06 so individual
// Noble-USDC holders on Terra Classic have a way out before Circle
// retires CCTP v1 (the only version Noble supports) on 2026-12-01 - see
// project notes.
function DirectOutboundIbcForm({ destination }: { destination: IbcSendDestination }) {
  const { t } = useTranslation();
  const chain = TERRA_CLASSIC_MAINNET;
  const { state: walletState, connect, disconnect } = useCosmosWallet(chain);
  const [providerMenuOpen, setProviderMenuOpen] = useState(false);
  const connectBtnRef = useRef<HTMLButtonElement>(null);
  const address = walletState.status === "connected" ? walletState.address : null;

  const balance = useBalance(address, destination.denom, chain.lcd);
  // USDC is never Terra Classic's own gas denom - gas always comes out of a
  // separate uluna balance, same reasoning as DirectOriginForm's Cosmos
  // Hub/Osmosis USDC path.
  const gasBalance = useBalance(address, "uluna", chain.lcd);
  const hasGasForFee = gasBalance.status === "loaded" && BigInt(gasBalance.amount) >= chain.maxGasReserve;

  const [destAddressInput, setDestAddressInput] = useState("");
  const destAddressValid = isValidNobleAddress(destAddressInput);
  const destAddressInvalid = destAddressInput !== "" && !destAddressValid;

  const [amountInput, setAmountInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [txHash, setTxHash] = useState<string | null>(null);
  // Same reasoning as DirectOriginForm's outcomeUnknown - see the comment
  // there.
  const [outcomeUnknown, setOutcomeUnknown] = useState(false);

  const amountNumber = Number(amountInput);
  const amountRaw = displayToMicro(amountNumber);
  const amountValid =
    Number.isFinite(amountNumber) &&
    amountNumber > 0 &&
    amountRaw > 0n &&
    balance.status === "loaded" &&
    amountRaw <= BigInt(balance.amount) &&
    hasGasForFee &&
    destAddressValid;
  const { transferAmount, treasuryAmount, feeKeeperAmount } = getDirectFeeSplit(chain.chainId, amountRaw);

  function handleMax() {
    // Unlike DirectOriginForm's uluna case, nothing here needs to be
    // reserved off the top of the USDC balance itself - gas comes entirely
    // out of the separate uluna balance checked by hasGasForFee.
    if (balance.status !== "loaded") return;
    setAmountInput(microToDisplay(BigInt(balance.amount)).toString());
  }

  async function handleSend() {
    if (walletState.status !== "connected" || !amountValid) return;
    setBusy(true);
    setError(null);
    try {
      const result = await sendUsdcOutToNoble(walletState.wallet, destination, amountRaw, destAddressInput);
      setTxHash(result.res.txResponse.txhash);
      setAmountInput("");
      balance.refetch();
    } catch (err) {
      // Same TypeError-vs-thrown-Error distinction as DirectOriginForm's
      // handleSend - see the comment there. Also caught here: the same
      // pollTx-timeout ambiguity as the Hyperlane leg's handleSend (this
      // form's own sibling below) - a plain `Error("Tx not found")` here
      // means the tx DID reach the chain and may still land, so it needs
      // the same outcomeUnknown treatment, not an ordinary retryable error
      // (Ronda 2 pre-mainnet audit finding, Opus, 2026-09-08, O5-C - this
      // leg doesn't yet carry the tx hash through that failure the way the
      // Hyperlane leg's does; only the message match is fixed here).
      if (err instanceof TypeError || (err instanceof Error && err.message === "Tx not found")) {
        console.error(err);
        setOutcomeUnknown(true);
      } else {
        setError(err instanceof Error ? err.message : t("onramp.outbound.sendFailed"));
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="onramp-panel">
      <p className="onramp-panel-desc">{t("onramp.outbound.ibcDesc", { chain: destination.label })}</p>

      {walletState.status === "connected" ? (
        <div className="onramp-wallet-row">
          <span className="onramp-wallet-dot" />
          <span className="onramp-wallet-address">{truncate(walletState.address)}</span>
          <button className="onramp-ghost-btn" onClick={disconnect}>
            {t("wallet.disconnect")}
          </button>
        </div>
      ) : walletState.status === "error" ? (
        (() => {
          const provider = WALLET_PROVIDERS.find((p) => p.id === walletState.providerId)!;
          return (
            <div className="onramp-wallet-row onramp-wallet-row-error">
              <span className="onramp-error-text">
                {t(`wallet.${walletState.kind}`, { provider: provider.name })}
              </span>
              {walletState.kind === "notInstalled" ? (
                <a className="onramp-main-btn" href={provider.installUrl} target="_blank" rel="noreferrer">
                  {t("wallet.install", { provider: provider.name })}
                </a>
              ) : (
                <button
                  className="onramp-main-btn"
                  onClick={() => connect(walletState.providerId, walletState.type)}
                >
                  {t("wallet.retry")}
                </button>
              )}
              <button className="onramp-ghost-btn" onClick={disconnect}>
                {t("wallet.chooseAnother")}
              </button>
            </div>
          );
        })()
      ) : (
        <>
          <button
            ref={connectBtnRef}
            className="onramp-main-btn"
            onClick={() => setProviderMenuOpen((open) => !open)}
            disabled={walletState.status === "connecting"}
            aria-haspopup="menu"
            aria-expanded={providerMenuOpen}
          >
            {walletState.status === "connecting" ? t("wallet.connecting") : t("onramp.outbound.connectButton")}
          </button>
          {/* No "Mobile (scan QR)" group here, same caution as
              DirectOutboundForm below - only MsgExecuteContract against
              Terra Classic via WalletConnect Amino signing was ever
              confirmed broken/fixed (see project notes); this leg signs a
              different message type (MsgIbcTransfer) that hasn't been
              tested that way, so there's no basis to assume it fares any
              better until proven with a real transfer. */}
          <p className="onramp-dest-warning">{t("onramp.outbound.mobileHint")}</p>
          {providerMenuOpen && (
            <WalletProviderPopover
              anchorRef={connectBtnRef}
              onClose={() => setProviderMenuOpen(false)}
              onSelect={(providerId, type) => {
                setProviderMenuOpen(false);
                connect(providerId, type);
              }}
              allowMobile={false}
            />
          )}
        </>
      )}

      {walletState.status === "connected" && (
        <>
          {balance.status === "loaded" && (
            <p className="onramp-balance-note">
              {t("onramp.direct.balance", {
                amount: microToDisplay(BigInt(balance.amount)).toFixed(2),
                symbol: destination.symbol,
              })}
            </p>
          )}
          <label className="onramp-field-label" htmlFor="outbound-ibc-amount">
            {t("onramp.direct.amountLabel")}
          </label>
          <div className="onramp-input-row">
            <div className="onramp-input-wrap">
              <input
                id="outbound-ibc-amount"
                type="number"
                min={0}
                step="0.01"
                value={amountInput}
                onChange={(e) => {
                  setAmountInput(e.target.value);
                  setTxHash(null);
                }}
                className="onramp-input"
              />
              <span className="onramp-input-unit">{destination.symbol}</span>
            </div>
            {balance.status === "loaded" && (
              <button type="button" className="onramp-ghost-btn" onClick={handleMax}>
                {t("wheel.redeemMax")}
              </button>
            )}
          </div>

          <label className="onramp-field-label" htmlFor="outbound-ibc-address">
            {t("onramp.outbound.ibcAddressLabel")}
          </label>
          <div className={"onramp-input-wrap" + (destAddressInvalid ? " onramp-dest-input-invalid" : "")}>
            <input
              id="outbound-ibc-address"
              type="text"
              placeholder={t("onramp.outbound.ibcAddressPlaceholder")}
              value={destAddressInput}
              onChange={(e) => setDestAddressInput(e.target.value.trim())}
              className="onramp-input"
            />
          </div>
          {destAddressInvalid ? (
            <p className="onramp-error-text">{t("onramp.outbound.ibcAddressInvalid")}</p>
          ) : (
            <p className="onramp-dest-warning">{t("onramp.direct.destAddressWarning")}</p>
          )}

          {gasBalance.status === "loaded" && !hasGasForFee && (
            <p className="onramp-error-text">{t("onramp.outbound.ibcGasNeeded")}</p>
          )}

          {amountValid && (
            <p className="onramp-breakdown">
              {t("onramp.outbound.ibcBreakdown", {
                fee: microToDisplay(treasuryAmount + feeKeeperAmount).toFixed(4),
                symbol: destination.symbol,
                send: microToDisplay(transferAmount).toFixed(2),
                address: truncate(destAddressInput),
                chain: destination.label,
              })}
            </p>
          )}

          <button
            className="onramp-main-btn onramp-send-btn"
            onClick={handleSend}
            disabled={busy || !amountValid || outcomeUnknown}
          >
            {busy ? t("onramp.direct.sending") : t("onramp.outbound.sendButton", { chain: destination.label })}
          </button>
          {error && <p className="onramp-error-text">{error}</p>}
          {outcomeUnknown && (
            <div className="onramp-outcome-unknown">
              <p className="onramp-error-text">{t("onramp.direct.outcomeUnknown")}</p>
              <button
                type="button"
                className="onramp-ghost-btn"
                onClick={() => {
                  setOutcomeUnknown(false);
                  balance.refetch();
                }}
              >
                {t("onramp.direct.outcomeUnknownAck")}
              </button>
            </div>
          )}
          {txHash && <p className="onramp-success-text">{t("onramp.direct.sent", { hash: txHash })}</p>}
        </>
      )}
    </div>
  );
}

// Mirrors DirectOriginForm's structure/validation rigor, adapted for the
// reversed direction (2026-09-02): the wallet connects to Terra Classic
// itself (always TERRA_CLASSIC_MAINNET, not per-tab), the asset is
// LUNC/USTC leaving TC rather than something arriving, and the pasted
// address is EVM/Solana-shaped instead of terra1... Kept as its own
// component rather than parameterizing DirectOriginForm - the extra
// Hyperlane gas reserve (ulunaReserve below) doesn't fit that component's
// existing gasIsSameDenom/maxGasReserve math without contorting it.
function DirectOutboundForm({
  destination,
  previewAssets,
}: {
  destination: HyperlaneDestination;
  previewAssets: Set<string>;
}) {
  const { t } = useTranslation();
  const chain = TERRA_CLASSIC_MAINNET;
  const { state: walletState, connect, disconnect } = useCosmosWallet(chain);
  const [providerMenuOpen, setProviderMenuOpen] = useState(false);
  const connectBtnRef = useRef<HTMLButtonElement>(null);
  const address = walletState.status === "connected" ? walletState.address : null;
  const { copiedKey, copy } = useCopyable();

  // Which assets this destination actually has a route for (JURIS is
  // Solana-only) - see onrampConfig.ts's HyperlaneDestination.tokenAddress.
  const availableAssets = availableHyperlaneAssets(destination, previewAssets);
  const [assetSymbol, setAssetSymbol] = useState<HyperlaneAsset>(availableAssets[0]);
  const warp = HYPERLANE_TERRA_CLASSIC_WARP[assetSymbol];

  // LUNC/USTC (bank denom) go through the ordinary balance hook; JURIS (and
  // any future CW20) through the CW20 one - both hooks are always called
  // (never conditionally), disabled via a null address/denom/contract arg
  // when not the active kind, same pattern gasIsSameDenom/ulunaBalance
  // already use below. See onrampConfig.ts's HyperlaneCw20Warp for why a
  // CW20 balance can't go through useBalance at all.
  const nativeBalance = useBalance(
    warp.kind === "native" ? address : null,
    warp.kind === "native" ? warp.denom : undefined,
    chain.lcd
  );
  const cw20Balance = useCw20Balance(
    warp.kind === "cw20" ? address : null,
    warp.kind === "cw20" ? warp.tokenContract : null,
    chain.rpc
  );
  const balance = warp.kind === "native" ? nativeBalance : cw20Balance;

  // The Hyperlane interchain gas payment is always uluna, on top of the
  // ordinary tx gas reserve (chain.maxGasReserve, also uluna) - when the
  // asset being bridged ISN'T uluna (USTC/JURIS), both draw from a wholly
  // separate uluna balance the asset balance above says nothing about.
  // Same gasIsSameDenom reasoning as DirectOriginForm, with the IGP fee
  // folded into what has to be reserved/checked. Live-quoted per
  // asset/destination (queryHyperlaneGas.ts) rather than a hardcoded
  // constant - see that file's comment for why a hardcoded number was
  // silently burning ~300-450 LUNC per transfer (2026-09-04 audit finding).
  const assetIsUluna = warp.kind === "native" && warp.denom === "uluna";
  const warpContract = warp.kind === "cw20" ? warp.warpContract : warp.contract;
  const gasFee = useHyperlaneGasFee(warpContract, destination.domain, chain.rpc);
  const igpFeeUluna = gasFee.status === "loaded" ? gasFee.amountUluna : null;
  const ulunaReserve = igpFeeUluna === null ? null : igpFeeUluna + chain.maxGasReserve;
  const ulunaBalance = useBalance(assetIsUluna ? null : address, "uluna", chain.lcd);
  const hasUlunaForFee =
    assetIsUluna || (ulunaReserve !== null && ulunaBalance.status === "loaded" && BigInt(ulunaBalance.amount) >= ulunaReserve);

  const [destAddressInput, setDestAddressInput] = useState("");
  const destAddressValidator = destination.kind === "evm" ? isValidEvmAddress : isValidSolanaAddress;
  const destAddressValid = destAddressValidator(destAddressInput);
  const destAddressInvalid = destAddressInput !== "" && !destAddressValid;

  const [amountInput, setAmountInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [txHash, setTxHash] = useState<string | null>(null);
  // Same reasoning as DirectOriginForm's outcomeUnknown - see the comment
  // there.
  const [outcomeUnknown, setOutcomeUnknown] = useState(false);
  // Set only for a TxOutcomeUnknownError (pollTx timeout) - unlike a
  // TypeError, that case always has a real tx hash to point the user at
  // (Ronda 2 pre-mainnet audit finding, Opus, 2026-09-08 - see
  // broadcastAndPoll's own comment in onrampActions.ts).
  const [outcomeUnknownTxHash, setOutcomeUnknownTxHash] = useState<string | null>(null);

  const amountNumber = Number(amountInput);
  const amountRaw = displayToMicro(amountNumber);
  const amountValid =
    Number.isFinite(amountNumber) &&
    amountNumber > 0 &&
    amountRaw > 0n &&
    balance.status === "loaded" &&
    amountRaw <= BigInt(balance.amount) &&
    (!assetIsUluna || (ulunaReserve !== null && amountRaw + ulunaReserve <= BigInt(balance.amount))) &&
    hasUlunaForFee &&
    destAddressValid;
  const { transferAmount, treasuryAmount, feeKeeperAmount } = getDirectFeeSplit(chain.chainId, amountRaw);

  function handleAssetChange(symbol: string) {
    if (!availableAssets.includes(symbol as HyperlaneAsset)) return;
    setAssetSymbol(symbol as HyperlaneAsset);
    setAmountInput("");
    setTxHash(null);
    setError(null);
    setOutcomeUnknown(false);
  }

  function handleMax() {
    // Only uluna needs headroom reserved off the top - a USTC balance
    // doesn't need any of itself held back (the IGP fee + tx gas come out
    // of the separate uluna balance instead, checked by hasUlunaForFee).
    // Requires the live gas quote to have loaded when the asset itself IS
    // uluna, since that's what sizes the reserve.
    if (balance.status !== "loaded" || (assetIsUluna && ulunaReserve === null)) return;
    const raw = BigInt(balance.amount);
    const reserve = assetIsUluna ? (ulunaReserve as bigint) : 0n;
    const max = raw > reserve ? raw - reserve : 0n;
    setAmountInput(microToDisplay(max).toString());
  }

  async function handleSend() {
    if (walletState.status !== "connected" || !amountValid) return;
    setBusy(true);
    setError(null);
    // Re-quote right before signing rather than reusing whatever loaded
    // when this form mounted - keeps the gap between "price quoted" and
    // "price actually paid" as small as possible. quoteHyperlaneGasFee
    // already bakes in a margin (see that file) - not re-applied here on
    // purpose, so this stays consistent with the mounted quote (igpFeeUluna
    // below) instead of stacking a second margin on top or drifting out of
    // sync with it (CodeRabbit finding, PR #49: an earlier version of this
    // only margined the fresh quote, not the loaded one used for
    // ulunaReserve/handleMax/the breakdown, so Max could reserve too little
    // and this same re-validation would then wrongly reject it). Kept in
    // its own try/catch, separate from the broadcast below: a failure here
    // means nothing was ever signed or sent, so it's an ordinary retriable
    // error, not the "did my transfer actually go through?" case that
    // outcomeUnknown below is for.
    let freshIgpFeeUluna: bigint;
    try {
      freshIgpFeeUluna = await quoteHyperlaneGasFee(chain.rpc, warpContract, destination.domain);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't fetch the current gas price. Try again.");
      setBusy(false);
      return;
    }
    // amountValid above only checked against the quote this form mounted
    // with, not this fresh one - if the live price moved up in the
    // meantime, that stale check could pass while this fee doesn't
    // actually fit the balance (CodeRabbit finding, PR #49). Re-validate
    // against the fresh fee before signing anything.
    const freshUlunaReserve = freshIgpFeeUluna + chain.maxGasReserve;
    const freshFeeFits = assetIsUluna
      ? balance.status === "loaded" && amountRaw + freshUlunaReserve <= BigInt(balance.amount)
      : ulunaBalance.status === "loaded" && BigInt(ulunaBalance.amount) >= freshUlunaReserve;
    if (!freshFeeFits) {
      setError("The interchain gas price just moved - try again.");
      setBusy(false);
      return;
    }
    try {
      const result = await sendOutViaHyperlane(
        walletState.wallet,
        assetSymbol,
        destination,
        amountRaw,
        destAddressInput,
        freshIgpFeeUluna
      );
      setTxHash(result.res.txResponse.txhash);
      setAmountInput("");
      balance.refetch();
      if (!assetIsUluna) ulunaBalance.refetch();
    } catch (err) {
      // Same TypeError-vs-thrown-Error distinction as DirectOriginForm's
      // handleSend - see the comment there. Also caught here: cosmes'
      // broadcastTxSync is broadcastTx (returns a real tx hash) followed by
      // pollTx (waits up to ~128s for that hash to show up in a block) - if
      // congestion means pollTx exhausts its attempts, it throws a plain
      // `Error("Tx not found")` even though the tx DID reach the chain and
      // may still land. That's the same "did this actually go through?"
      // ambiguity as the TypeError case, not an ordinary pre-broadcast
      // failure - retrying here risks the user paying and sending twice
      // (Ronda 2 Hyperlane pre-mainnet audit finding, Fable, 2026-09-08).
      // TxOutcomeUnknownError (onrampActions.ts) carries the real tx hash
      // through that same failure instead of discarding it, so the user has
      // something concrete to go check (Opus, 2026-09-08 follow-up finding
      // on Fable's fix above).
      if (err instanceof TxOutcomeUnknownError) {
        console.error(err);
        setOutcomeUnknownTxHash(err.txHash);
        setOutcomeUnknown(true);
      } else if (err instanceof TypeError) {
        console.error(err);
        setOutcomeUnknown(true);
      } else if (err instanceof HyperlaneGasQuoteStaleError) {
        // The chain itself rejected the tx atomically because the interchain
        // gas price moved between our quote and the tx actually confirming
        // (Ronda 2 Hyperlane pre-mainnet audit finding, Nemotron, 2026-09-08,
        // re-derived against the real mailbox/IGP contract source) - nothing
        // was moved or lost, so this is a plain retry, not outcomeUnknown.
        setError(t("onramp.outbound.gasQuoteStale"));
      } else {
        setError(err instanceof Error ? err.message : t("onramp.outbound.sendFailed"));
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="onramp-panel">
      <p className="onramp-panel-desc">{t("onramp.outbound.desc", { chain: destination.label })}</p>

      <select
        className="onramp-asset-select"
        value={assetSymbol}
        onChange={(e) => handleAssetChange(e.target.value)}
        aria-label={t("onramp.direct.assetSelectLabel")}
        disabled={busy}
      >
        {availableAssets.map((sym) => (
          <option key={sym} value={sym}>
            {sym}
          </option>
        ))}
      </select>

      {walletState.status === "connected" ? (
        <div className="onramp-wallet-row">
          <span className="onramp-wallet-dot" />
          <span className="onramp-wallet-address">{truncate(walletState.address)}</span>
          <button className="onramp-ghost-btn" onClick={disconnect}>
            {t("wallet.disconnect")}
          </button>
        </div>
      ) : walletState.status === "error" ? (
        (() => {
          const provider = WALLET_PROVIDERS.find((p) => p.id === walletState.providerId)!;
          return (
            <div className="onramp-wallet-row onramp-wallet-row-error">
              <span className="onramp-error-text">
                {t(`wallet.${walletState.kind}`, { provider: provider.name })}
              </span>
              {walletState.kind === "notInstalled" ? (
                <a className="onramp-main-btn" href={provider.installUrl} target="_blank" rel="noreferrer">
                  {t("wallet.install", { provider: provider.name })}
                </a>
              ) : (
                <button
                  className="onramp-main-btn"
                  onClick={() => connect(walletState.providerId, walletState.type)}
                >
                  {t("wallet.retry")}
                </button>
              )}
              <button className="onramp-ghost-btn" onClick={disconnect}>
                {t("wallet.chooseAnother")}
              </button>
            </div>
          );
        })()
      ) : (
        <>
          <button
            ref={connectBtnRef}
            className="onramp-main-btn"
            onClick={() => setProviderMenuOpen((open) => !open)}
            disabled={walletState.status === "connecting"}
            aria-haspopup="menu"
            aria-expanded={providerMenuOpen}
          >
            {walletState.status === "connecting" ? t("wallet.connecting") : t("onramp.outbound.connectButton")}
          </button>
          {/* No "Mobile (scan QR)" group here - see allowMobile's comment in
              WalletProviderOptions.tsx. The hint below points phone users
              at the option that does work (open this site inside Keplr's/
              Galaxy Station's own app, then use the plain, non-QR button
              above). */}
          <p className="onramp-dest-warning">{t("onramp.outbound.mobileHint")}</p>
          {providerMenuOpen && (
            <WalletProviderPopover
              anchorRef={connectBtnRef}
              onClose={() => setProviderMenuOpen(false)}
              onSelect={(providerId, type) => {
                setProviderMenuOpen(false);
                connect(providerId, type);
              }}
              allowMobile={false}
            />
          )}
        </>
      )}

      {walletState.status === "connected" && (
        <>
          {balance.status === "loaded" && (
            <p className="onramp-balance-note">
              {t("onramp.direct.balance", {
                amount: microToDisplay(BigInt(balance.amount)).toFixed(2),
                symbol: assetSymbol,
              })}
            </p>
          )}
          <label className="onramp-field-label" htmlFor={`outbound-amount-${destination.domain}`}>
            {t("onramp.direct.amountLabel")}
          </label>
          <div className="onramp-input-row">
            <div className="onramp-input-wrap">
              <input
                id={`outbound-amount-${destination.domain}`}
                type="number"
                min={0}
                step="0.01"
                value={amountInput}
                onChange={(e) => {
                  setAmountInput(e.target.value);
                  setTxHash(null);
                }}
                className="onramp-input"
                disabled={busy}
              />
              <span className="onramp-input-unit">{assetSymbol}</span>
            </div>
            {balance.status === "loaded" && (
              <button type="button" className="onramp-ghost-btn" onClick={handleMax} disabled={busy}>
                {t("wheel.redeemMax")}
              </button>
            )}
          </div>

          <label className="onramp-field-label" htmlFor={`outbound-address-${destination.domain}`}>
            {destination.kind === "evm"
              ? t("onramp.outbound.evmAddressLabel", { chain: destination.label })
              : t("onramp.outbound.solanaAddressLabel")}
          </label>
          <div className={"onramp-input-wrap" + (destAddressInvalid ? " onramp-dest-input-invalid" : "")}>
            <input
              id={`outbound-address-${destination.domain}`}
              type="text"
              placeholder={destination.kind === "evm" ? "0x..." : t("onramp.outbound.solanaAddressPlaceholder")}
              value={destAddressInput}
              onChange={(e) => setDestAddressInput(e.target.value.trim())}
              className="onramp-input"
              disabled={busy}
            />
          </div>
          {destAddressInvalid ? (
            <p className="onramp-error-text">
              {destination.kind === "evm"
                ? t("onramp.outbound.evmAddressInvalid")
                : t("onramp.outbound.solanaAddressInvalid")}
            </p>
          ) : (
            <p className="onramp-dest-warning">{t("onramp.direct.destAddressWarning")}</p>
          )}

          {!assetIsUluna && ulunaBalance.status === "loaded" && !hasUlunaForFee && (
            <p className="onramp-error-text">
              {ulunaReserve !== null
                ? t("onramp.outbound.gasNeeded", { amount: microToDisplay(ulunaReserve).toFixed(0) })
                : t("onramp.outbound.gasNeededUnknown")}
            </p>
          )}
          {gasFee.status === "error" && (
            <p className="onramp-error-text">
              {t("onramp.outbound.gasPriceError")}{" "}
              <button type="button" className="onramp-ghost-btn" onClick={gasFee.refetch}>
                {t("onramp.outbound.gasPriceRetry")}
              </button>
            </p>
          )}

          {/* Wallets don't auto-detect a brand-new token by themselves (an
              EVM wallet needs the contract address pasted in manually;
              Solana wallets are more likely to pick it up on their own,
              but not guaranteed) - found live, 2026-09-02: the user sent a
              real transfer and couldn't find the balance until told the
              exact contract address to add. Shown before sending (so it
              can be copied ahead of time) and repeated in the success
              message below, since that's the moment it's actually needed.
              The full address is shown (not truncated like a wallet
              address elsewhere in this file) - the whole point here is
              letting someone check it against a source they trust before
              trusting it enough to paste into their own wallet. */}
          <div className="onramp-dest-warning onramp-token-hint">
            <span>
              {destination.kind === "evm"
                ? t("onramp.outbound.tokenHintEvm", { symbol: assetSymbol })
                : t("onramp.outbound.tokenHintSolana")}
            </span>
            <div className="onramp-token-hint-row">
              <code>{destination.tokenAddress[assetSymbol] ?? ""}</code>
              <button
                type="button"
                className="onramp-ghost-btn"
                onClick={() => copy("outbound-hint", destination.tokenAddress[assetSymbol] ?? "")}
              >
                {copiedKey === "outbound-hint" ? t("verify.copied") : t("verify.copy")}
              </button>
            </div>
          </div>

          {amountValid && (
            <p className="onramp-breakdown">
              {t("onramp.outbound.breakdown", {
                fee: microToDisplay(treasuryAmount + feeKeeperAmount).toFixed(4),
                symbol: assetSymbol,
                send: microToDisplay(transferAmount).toFixed(2),
                chain: destination.label,
                gas: microToDisplay(igpFeeUluna ?? 0n).toFixed(2),
              })}
            </p>
          )}

          <button
            className="onramp-main-btn onramp-send-btn"
            onClick={handleSend}
            disabled={busy || !amountValid || outcomeUnknown}
          >
            {busy ? t("onramp.direct.sending") : t("onramp.outbound.sendButton", { chain: destination.label })}
          </button>
          {error && <p className="onramp-error-text">{error}</p>}
          {outcomeUnknown && (
            <div className="onramp-outcome-unknown">
              <p className="onramp-error-text">
                {outcomeUnknownTxHash
                  ? t("onramp.direct.outcomeUnknownWithHash", { hash: outcomeUnknownTxHash })
                  : t("onramp.direct.outcomeUnknown")}
              </p>
              <button
                type="button"
                className="onramp-ghost-btn"
                onClick={() => {
                  setOutcomeUnknown(false);
                  setOutcomeUnknownTxHash(null);
                  balance.refetch();
                  // O5-D (Ronda 2 pre-mainnet audit, Opus, 2026-09-08): this
                  // used to only refetch `balance` - when the asset being
                  // bridged isn't uluna, the gas actually spent comes out of
                  // the separate ulunaBalance below, which stayed stale.
                  if (!assetIsUluna) ulunaBalance.refetch();
                }}
              >
                {t("onramp.direct.outcomeUnknownAck")}
              </button>
            </div>
          )}
          {txHash && (
            <div className="onramp-success-text onramp-token-hint">
              <p>{t("onramp.direct.sent", { hash: txHash })}</p>
              <span>
                {destination.kind === "evm"
                  ? t("onramp.outbound.tokenHintEvm", { symbol: assetSymbol })
                  : t("onramp.outbound.tokenHintSolana")}
              </span>
              <div className="onramp-token-hint-row">
                <code>{destination.tokenAddress[assetSymbol] ?? ""}</code>
                <button
                  type="button"
                  className="onramp-ghost-btn"
                  onClick={() => copy("outbound-success", destination.tokenAddress[assetSymbol] ?? "")}
                >
                  {copiedKey === "outbound-success" ? t("verify.copied") : t("verify.copy")}
                </button>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
