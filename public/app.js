(() => {
  const SAMPLE_WALLET = "4jhFpYCeEXWWn1MxirL8jTfjVNpZeHy1B8HkCNdYobJ4";
  let authToken = sessionStorage.getItem("posin_token") || "";
  let cachedConfig = null;
  let pendingConfirmAction = null;

  // --- Theme Persistence (Dark default, Light toggle) ---
  const savedTheme = localStorage.getItem("posin_theme");
  if (savedTheme === "light") {
    document.documentElement.classList.add("light");
  }
  function syncThemeIcons() {
    const isLight = document.documentElement.classList.contains("light");
    document.getElementById("themeIconSun").classList.toggle("hidden", isLight);
    document.getElementById("themeIconMoon").classList.toggle("hidden", !isLight);
  }
  syncThemeIcons();

  document.getElementById("themeToggleBtn").addEventListener("click", () => {
    const isLight = document.documentElement.classList.toggle("light");
    localStorage.setItem("posin_theme", isLight ? "light" : "dark");
    syncThemeIcons();
  });

  // --- Toast Notifications (shadcn/ui Toast) ---
  function showToast(title, description = "", variant = "default") {
    const vp = document.getElementById("toastViewport");
    const el = document.createElement("div");
    el.className = "toast" + (variant === "error" ? " toast-error" : "");
    el.innerHTML = `
      <div>
        <div class="toast-title"></div>
        ${description ? '<div class="toast-desc"></div>' : ""}
      </div>
      <button type="button" class="btn btn-ghost btn-icon" style="width:24px;height:24px;" aria-label="Dismiss">&times;</button>
    `;
    el.querySelector(".toast-title").textContent = title;
    if (description) el.querySelector(".toast-desc").textContent = description;
    el.querySelector("button").addEventListener("click", () => el.remove());
    vp.appendChild(el);
    setTimeout(() => el.remove(), 4500);
  }

  // --- API Helpers ---
  function apiHeaders() {
    const h = { "Content-Type": "application/json" };
    if (authToken) h["Authorization"] = "Bearer " + authToken;
    return h;
  }

  async function apiFetch(path, opts = {}) {
    const res = await fetch(path, {
      ...opts,
      headers: { ...apiHeaders(), ...(opts.headers || {}) },
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  // --- Tabs ---
  function switchTab(tab) {
    document.querySelectorAll(".tab-trigger").forEach((btn) => {
      btn.setAttribute("aria-selected", btn.dataset.tab === tab ? "true" : "false");
    });
    ["queue", "inspect", "connect"].forEach((t) => {
      document.getElementById("panel-" + t).classList.toggle("hidden", t !== tab);
    });
  }

  document.querySelectorAll(".tab-trigger").forEach((btn) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.tab));
  });

  // --- Auth Dialog ---
  const authDialog = document.getElementById("authDialog");
  const tokenInput = document.getElementById("tokenInput");
  if (authToken) tokenInput.value = authToken;

  document.getElementById("openAuthBtn").addEventListener("click", () => {
    tokenInput.value = authToken;
    authDialog.classList.remove("hidden");
    tokenInput.focus();
  });
  document.getElementById("closeAuthBtn").addEventListener("click", () => {
    authDialog.classList.add("hidden");
  });
  document.getElementById("saveTokenBtn").addEventListener("click", async () => {
    authToken = tokenInput.value.trim();
    sessionStorage.setItem("posin_token", authToken);
    authDialog.classList.add("hidden");
    await refreshAll();
    showToast("Authentication updated", authToken ? "Bearer token applied for this session." : "Cleared session token.");
  });

  // --- Confirm AlertDialog ---
  const confirmDialog = document.getElementById("confirmDialog");
  function openConfirmDialog({ title, desc, meta, confirmLabel, onConfirm }) {
    document.getElementById("confirmTitle").textContent = title;
    document.getElementById("confirmDesc").textContent = desc;
    document.getElementById("confirmMeta").textContent = meta;
    document.getElementById("confirmProceedBtn").textContent = confirmLabel || "Approve & Sign";
    pendingConfirmAction = onConfirm;
    confirmDialog.classList.remove("hidden");
  }

  document.getElementById("confirmCancelBtn").addEventListener("click", () => {
    pendingConfirmAction = null;
    confirmDialog.classList.add("hidden");
  });
  document.getElementById("confirmProceedBtn").addEventListener("click", async () => {
    const fn = pendingConfirmAction;
    pendingConfirmAction = null;
    confirmDialog.classList.add("hidden");
    if (fn) await fn();
  });

  // --- Load Config & Market Telemetry ---
  async function loadConfig() {
    const cfg = await apiFetch("/api/config");
    cachedConfig = cfg;

    const modeEl = document.getElementById("modeBadge");
    if (cfg.dryRun) {
      modeEl.className = "badge badge-warning";
      modeEl.innerHTML = `<span class="status-dot"></span><span>DRY_RUN · Safe Sim</span>`;
    } else {
      modeEl.className = "badge badge-destructive";
      modeEl.innerHTML = `<span class="status-dot"></span><span>LIVE BROADCAST</span>`;
    }

    const signerEl = document.getElementById("signerBadge");
    if (cfg.signer?.publicKey) {
      const pk = cfg.signer.publicKey;
      signerEl.className = "badge badge-success font-mono";
      signerEl.textContent = `Signer: ${pk.slice(0, 4)}...${pk.slice(-4)}`;
    } else if (cfg.signerConfigured) {
      signerEl.className = "badge badge-warning font-mono";
      signerEl.textContent = cfg.authorized ? "Signer key error" : "Unlock required";
    } else {
      signerEl.className = "badge badge-outline font-mono";
      signerEl.textContent = "Read-Only (No .env key)";
    }

    const walletInput = document.getElementById("walletInput");
    if (cfg.walletPublicKey && !walletInput.value) {
      walletInput.value = cfg.walletPublicKey;
    }

    document.getElementById("policyStrip").innerHTML = `
      <div class="card kpi-card">
        <div class="kpi-top"><span>Execution Mode</span></div>
        <div class="kpi-value font-mono">${escapeHtml(cfg.executionMode)}</div>
        <div class="kpi-sub">${cfg.dryRun ? "Simulates without broadcasting" : "Broadcasts on human approval"}</div>
      </div>
      <div class="card kpi-card">
        <div class="kpi-top"><span>Max Slippage Cap</span></div>
        <div class="kpi-value font-mono tabular-nums">${(cfg.policy.maxSlippageBps / 100).toFixed(2)}%</div>
        <div class="kpi-sub">${cfg.policy.maxSlippageBps} bps (hard ceiling 100 bps)</div>
      </div>
      <div class="card kpi-card">
        <div class="kpi-top"><span>Max 50/50 Swap Cap</span></div>
        <div class="kpi-value font-mono tabular-nums">$${Number(cfg.policy.maxSwapUsd).toLocaleString()}</div>
        <div class="kpi-sub">Queue TTL: ${cfg.policy.queueExpiryMinutes} min</div>
      </div>
      <div class="card kpi-card">
        <div class="kpi-top"><span>External Transfers</span></div>
        <div class="kpi-value font-mono" style="color:hsl(var(--success));">BLOCKED</div>
        <div class="kpi-sub">Whirlpool, SPL &amp; Jupiter v6 only</div>
      </div>
    `;

    const origin = window.location.origin;
    document.getElementById("httpSnippet").textContent = JSON.stringify(
      {
        mcpServers: {
          "posin-orca-copilot": {
            url: origin + "/mcp",
            headers: {
              Authorization: "Bearer <YOUR_MCP_AUTH_TOKEN>",
            },
          },
        },
      },
      null,
      2
    );

    document.getElementById("stdioSnippet").textContent = JSON.stringify(
      {
        mcpServers: {
          "posin-orca-copilot": {
            command: "node",
            args: ["/path/to/posin/dist/mcp-server.js"],
          },
        },
      },
      null,
      2
    );

    return cfg;
  }

  async function loadSpotPill() {
    try {
      const m = await apiFetch("/api/metrics");
      document.getElementById("spotPriceReadout").textContent = `$${Number(m.spotPrice).toFixed(2)}`;
      document.getElementById("aprReadout").textContent = `${Number(m.poolBaseFeeAprPct).toFixed(1)}%`;
    } catch {
      // non-fatal if unauthorized before token unlock
    }
  }

  // --- Load Approval Queue & Audit Table ---
  async function loadQueue() {
    const listEl = document.getElementById("queueList");
    const auditBody = document.getElementById("auditTableBody");
    try {
      const data = await apiFetch("/api/queue");
      const pending = data.items.filter((i) => i.status === "pending_approval");
      document.getElementById("pendingCount").textContent = String(pending.length);

      if (data.items.length === 0) {
        listEl.innerHTML = `
          <div class="empty-state">
            <span class="empty-icon" aria-hidden="true">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10" />
                <path d="m9 12 2 2 4-4" />
              </svg>
            </span>
            <div class="empty-title">No pending approvals</div>
            <div class="empty-desc">
              Ask your connected AI model to analyze your pool and call <span class="inline-code">queue_orca_action</span>, or switch to <strong>Positions &amp; 4-Play Simulator</strong> to enqueue an action directly.
            </div>
            <button id="emptyGoInspectBtn" type="button" class="btn btn-outline btn-sm" style="margin-top:6px;">Open Position Inspector</button>
          </div>
        `;
        const goBtn = document.getElementById("emptyGoInspectBtn");
        if (goBtn) goBtn.addEventListener("click", () => switchTab("inspect"));
      } else {
        listEl.innerHTML = data.items
          .map((item) => {
            const statusBadge =
              item.status === "pending_approval"
                ? "badge-warning"
                : item.status === "executed" || item.status === "dry_run_executed"
                  ? "badge-success"
                  : "badge-destructive";
            const isPending = item.status === "pending_approval";
            const stepsHtml = item.built.transactions
              .map(
                (t) => `
                <div class="sim-step-row font-mono">
                  <span>Step ${t.stepNumber}: ${escapeHtml(t.label)}</span>
                  <span class="badge ${t.simulation.ok ? "badge-success" : "badge-warning"}">
                    ${t.simulation.ok ? `RPC OK · ${t.simulation.unitsConsumed || "?"} CU` : escapeHtml(t.simulation.error || "Check simulation")}
                  </span>
                </div>
              `
              )
              .join("");

            const execHtml = item.executionResults
              ? `<details class="details-toggle" open>
                   <summary>Execution Results</summary>
                   <pre class="code-block" style="margin-top:8px;">${escapeHtml(JSON.stringify(item.executionResults, null, 2))}</pre>
                 </details>`
              : "";

            return `
              <article class="queue-item" data-queue-id="${escapeHtml(item.id)}">
                <div class="row-between">
                  <div class="row-inline">
                    <span class="badge ${statusBadge}"><span class="status-dot"></span>${escapeHtml(item.status)}</span>
                    <span class="badge badge-secondary font-mono">${escapeHtml(item.action)}</span>
                    <span class="font-mono" style="font-size:12px; color:hsl(var(--muted-foreground));">${escapeHtml(item.id)} · via ${escapeHtml(item.requestedBy)}</span>
                  </div>
                  <span class="font-mono" style="font-size:12px; color:hsl(var(--muted-foreground));">Expires ${new Date(item.expiresAt).toLocaleTimeString()}</span>
                </div>

                <div>
                  <div style="font-weight:600; font-size:14px;">${escapeHtml(item.built.summary)}</div>
                  <div style="font-size:13px; color:hsl(var(--muted-foreground)); margin-top:3px;">
                    <strong style="color:hsl(var(--foreground)); font-weight:500;">Rationale:</strong> ${escapeHtml(item.rationale)}
                  </div>
                  <div class="font-mono" style="font-size:12px; color:hsl(var(--muted-foreground)); margin-top:4px;">
                    Wallet ${escapeHtml(item.walletAddress)} · Max Slippage ${(item.slippageBps / 100).toFixed(2)}%
                  </div>
                </div>

                <div class="stack" style="gap:6px;">${stepsHtml}</div>
                ${execHtml}

                ${
                  isPending
                    ? `<div class="row-inline" style="padding-top:4px;">
                        <button type="button" class="btn btn-default btn-sm btn-approve-item" data-id="${escapeHtml(item.id)}" data-action="${escapeHtml(item.action)}" data-summary="${escapeHtml(item.built.summary)}">
                          Approve &amp; Sign (.env Signer)
                        </button>
                        <button type="button" class="btn btn-destructive-outline btn-sm btn-reject-item" data-id="${escapeHtml(item.id)}">
                          Reject
                        </button>
                        <button type="button" class="btn btn-outline btn-sm btn-copy-b64" data-b64="${escapeHtml(item.built.transactions[0]?.unsignedTxBase64 || "")}">
                          Copy Unsigned Base64
                        </button>
                      </div>`
                    : ""
                }
              </article>
            `;
          })
          .join("");

        listEl.querySelectorAll(".btn-approve-item").forEach((btn) => {
          btn.addEventListener("click", () => {
            const id = btn.dataset.id;
            const action = btn.dataset.action;
            const summary = btn.dataset.summary;
            openConfirmDialog({
              title: cachedConfig?.dryRun
                ? `Approve Dry-Run Simulation (${action})`
                : `Approve Live Broadcast (${action})`,
              desc: summary,
              meta: `Queue ID: ${id} · Mode: ${cachedConfig?.dryRun ? "DRY_RUN (no broadcast)" : "LIVE MAINNET"}`,
              confirmLabel: cachedConfig?.dryRun ? "Run Signed Dry-Run" : "Sign & Broadcast",
              onConfirm: async () => {
                try {
                  const res = await apiFetch(`/api/queue/${encodeURIComponent(id)}/approve`, {
                    method: "POST",
                    body: "{}",
                  });
                  showToast("Action processed", `Status: ${res.item.status}`);
                  await loadQueue();
                } catch (err) {
                  showToast("Approval failed", err.message, "error");
                }
              },
            });
          });
        });

        listEl.querySelectorAll(".btn-reject-item").forEach((btn) => {
          btn.addEventListener("click", async () => {
            const id = btn.dataset.id;
            try {
              await apiFetch(`/api/queue/${encodeURIComponent(id)}/reject`, {
                method: "POST",
                body: JSON.stringify({ reason: "Rejected by user in Web UI" }),
              });
              showToast("Proposal rejected", `Item ${id} marked rejected.`);
              await loadQueue();
            } catch (err) {
              showToast("Reject failed", err.message, "error");
            }
          });
        });

        listEl.querySelectorAll(".btn-copy-b64").forEach((btn) => {
          btn.addEventListener("click", async () => {
            try {
              await navigator.clipboard.writeText(btn.dataset.b64 || "");
              showToast("Copied Base64 transaction", "Paste into Solana Explorer Inspector or Phantom Fallback Signer.");
            } catch {
              showToast("Clipboard blocked", "Copy manually from transaction details.", "error");
            }
          });
        });
      }

      // Render Audit Trail Table
      if (!data.audit || data.audit.length === 0) {
        auditBody.innerHTML = `<tr><td colspan="4" style="color:hsl(var(--muted-foreground)); text-align:center; padding:20px;">No audit events recorded yet.</td></tr>`;
      } else {
        auditBody.innerHTML = data.audit
          .map((ev) => {
            const ts = ev.timestamp ? new Date(ev.timestamp).toLocaleString() : "—";
            const eventName = ev.event || "event";
            const badgeCls = eventName.includes("executed")
              ? "badge-success"
              : eventName.includes("queued")
                ? "badge-warning"
                : eventName.includes("reject") || eventName.includes("fail") || eventName.includes("block")
                  ? "badge-destructive"
                  : "badge-secondary";
            const summaryDetail = ev.action
              ? `${ev.action}${ev.dryRun ? " (dry-run)" : ""}`
              : ev.reason || JSON.stringify(ev.reasons || "");
            return `
              <tr>
                <td class="font-mono tabular-nums" style="color:hsl(var(--muted-foreground)); white-space:nowrap;">${escapeHtml(ts)}</td>
                <td><span class="badge ${badgeCls}">${escapeHtml(eventName)}</span></td>
                <td class="font-mono">${escapeHtml(ev.id || "—")}</td>
                <td class="font-mono" style="color:hsl(var(--muted-foreground));">${escapeHtml(summaryDetail)}</td>
              </tr>
            `;
          })
          .join("");
      }
    } catch (err) {
      listEl.innerHTML = `
        <div class="empty-state">
          <div class="empty-title">Unable to load queue</div>
          <div class="empty-desc">${escapeHtml(err.message)}</div>
        </div>
      `;
    }
  }

  // --- Live Position Inspector & 4-Play Simulator ---
  async function enqueueFromUi(payload) {
    try {
      const res = await apiFetch("/api/queue", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      showToast("Added to Approval Queue", `${res.item.id} (${res.item.action}) ready for review.`);
      switchTab("queue");
      await loadQueue();
    } catch (err) {
      showToast("Failed to queue action", err.message, "error");
    }
  }

  function renderRangeBar(spot, lower, upper, asymRange) {
    const vals = [spot, lower, upper];
    if (asymRange) vals.push(asymRange.lowerPrice, asymRange.upperPrice);
    const minP = Math.min(...vals) * 0.94;
    const maxP = Math.max(...vals) * 1.06;
    const pct = (p) => Math.max(0, Math.min(100, ((p - minP) / Math.max(1, maxP - minP)) * 100));
    const curL = pct(lower);
    const curW = Math.max(2, pct(upper) - curL);
    const inRange = spot >= lower && spot <= upper;
    const asymHtml = asymRange
      ? `<div class="range-band-proposed" style="left:${pct(asymRange.lowerPrice).toFixed(1)}%; width:${Math.max(2, pct(asymRange.upperPrice) - pct(asymRange.lowerPrice)).toFixed(1)}%;" title="Proposed Asymmetric 100% SOL Range"></div>`
      : "";
    return `
      <div class="range-track" aria-label="Price range visualization">
        <div class="range-band-current ${inRange ? "in-range" : ""}" style="left:${curL.toFixed(1)}%; width:${curW.toFixed(1)}%;"></div>
        ${asymHtml}
        <div class="range-spot-pin" style="left:${pct(spot).toFixed(1)}%;" title="Current Spot $${spot}"></div>
      </div>
    `;
  }

  async function inspectWallet() {
    const wallet = document.getElementById("walletInput").value.trim();
    const statusEl = document.getElementById("inspectStatus");
    const cont = document.getElementById("positionsContainer");
    if (!wallet) {
      showToast("Wallet required", "Enter a public Solana wallet address to inspect.", "error");
      return;
    }
    statusEl.textContent = "Querying Solana Mainnet Orca Whirlpools & running 4-Play simulations...";
    cont.innerHTML = "";
    try {
      const data = await apiFetch("/api/positions?wallet=" + encodeURIComponent(wallet));
      statusEl.textContent = `Found ${data.positions.length} active Whirlpool position(s) for ${wallet}.`;
      if (data.positions.length === 0) {
        cont.innerHTML = `<div class="empty-state"><div class="empty-title">No Orca Whirlpool positions found</div><div class="empty-desc">This wallet currently holds zero open Whirlpool position NFTs.</div></div>`;
        return;
      }

      for (const pos of data.positions) {
        const simData = await apiFetch("/api/simulate", {
          method: "POST",
          body: JSON.stringify({
            whirlpoolAddress: pos.whirlpoolAddress,
            lowerPrice: pos.lowerPrice,
            upperPrice: pos.upperPrice,
            principalSol: pos.principalSol,
            principalUsdc: pos.principalUsdc,
            unclaimedFeeSol: pos.unclaimedFeeSol,
            unclaimedFeeUsdc: pos.unclaimedFeeUsdc,
            horizonDays: 7,
          }),
        });
        const sim = simData.simulation;
        const asym = sim.plays.find((p) => p.id === "asymmetric_100_sol");
        const isInRange = pos.status === "priceInRange";

        const card = document.createElement("div");
        card.className = "queue-item";
        card.innerHTML = `
          <div class="row-between">
            <div class="row-inline">
              <span class="badge ${isInRange ? "badge-success" : "badge-warning"}">
                <span class="status-dot"></span>${escapeHtml(pos.status)} (${pos.distanceToRangePct}%)
              </span>
              <strong style="font-size:15px;">${escapeHtml(pos.pair)} · $${pos.lowerPrice} – $${pos.upperPrice}</strong>
            </div>
            <span class="font-mono" style="font-size:12px; color:hsl(var(--muted-foreground));">Mint ${escapeHtml(pos.positionMint.slice(0, 6))}...${escapeHtml(pos.positionMint.slice(-4))}</span>
          </div>

          ${renderRangeBar(pos.spotPrice, pos.lowerPrice, pos.upperPrice, pos.status === "priceBelowRange" ? asym?.newRange : null)}

          <div class="kpi-grid">
            <div class="card kpi-card" style="padding:12px;">
              <div class="kpi-top"><span>Principal Value</span></div>
              <div class="kpi-value font-mono tabular-nums" style="font-size:17px;">$${Number(pos.principalValueUsd).toLocaleString()}</div>
              <div class="kpi-sub font-mono">${pos.principalSol.toFixed(3)} SOL · $${pos.principalUsdc.toFixed(1)} USDC</div>
            </div>
            <div class="card kpi-card" style="padding:12px;">
              <div class="kpi-top"><span>Unclaimed Fees</span></div>
              <div class="kpi-value font-mono tabular-nums" style="font-size:17px; color:hsl(var(--success));">$${Number(pos.unclaimedFeesUsd).toFixed(2)}</div>
              <div class="kpi-sub font-mono">${pos.unclaimedFeeSol.toFixed(4)} SOL + $${pos.unclaimedFeeUsdc.toFixed(2)}</div>
            </div>
            <div class="card kpi-card" style="padding:12px; grid-column: span 2;">
              <div class="kpi-top"><span>Co-Pilot Recommendation</span></div>
              <div style="font-weight:600; font-size:14px; margin-top:2px;">${escapeHtml(sim.recommendationTitle)}</div>
              <div class="kpi-sub">${escapeHtml(sim.rationale[0] || "")}</div>
            </div>
          </div>

          <div class="table-wrap">
            <table class="table">
              <thead>
                <tr>
                  <th>Strategy Play</th>
                  <th>SOL Sold Low</th>
                  <th>Est. Active APR</th>
                  <th>7d Exp. Value</th>
                </tr>
              </thead>
              <tbody>
                ${sim.plays
                  .map(
                    (p) => `
                  <tr>
                    <td style="font-weight:${p.id === sim.recommendedPlay ? "600" : "400"};">
                      ${escapeHtml(p.title)}
                      ${p.id === sim.recommendedPlay ? '<span class="badge badge-success" style="margin-left:6px;">Recommended</span>' : ""}
                    </td>
                    <td class="font-mono tabular-nums">${p.solSoldAtDip > 0 ? p.solSoldAtDip.toFixed(2) + " SOL" : "0 SOL"}</td>
                    <td class="font-mono tabular-nums">${p.estimatedInRangeAprPct.toFixed(1)}%</td>
                    <td class="font-mono tabular-nums">$${Number(p.expectedValueUsd).toLocaleString()}</td>
                  </tr>
                `
                  )
                  .join("")}
              </tbody>
            </table>
          </div>

          <div class="row-inline">
            <button type="button" class="btn btn-outline btn-sm btn-q-claim">Queue Claim Fees ($${Number(pos.unclaimedFeesUsd).toFixed(2)})</button>
            <button type="button" class="btn btn-outline btn-sm btn-q-withdraw">Queue Full Withdraw &amp; Close</button>
            ${
              pos.status === "priceBelowRange" && asym?.newRange
                ? `<button type="button" class="btn btn-default btn-sm btn-q-asym">Queue Asymmetric 100% SOL ($${asym.newRange.lowerPrice}–$${asym.newRange.upperPrice})</button>`
                : ""
            }
          </div>
        `;

        card.querySelector(".btn-q-claim").addEventListener("click", () =>
          enqueueFromUi({
            action: "claim_fees",
            walletAddress: wallet,
            positionMint: pos.positionMint,
            rationale: `Harvest $${pos.unclaimedFeesUsd} accrued swap fees from ${pos.pair} position`,
          })
        );
        card.querySelector(".btn-q-withdraw").addEventListener("click", () =>
          enqueueFromUi({
            action: "withdraw",
            walletAddress: wallet,
            positionMint: pos.positionMint,
            rationale: "Withdraw 100% liquidity and close position to reclaim ~0.002 SOL rent",
          })
        );
        const asymBtn = card.querySelector(".btn-q-asym");
        if (asymBtn && asym?.newRange) {
          asymBtn.addEventListener("click", () =>
            enqueueFromUi({
              action: "asymmetric_rerange",
              walletAddress: wallet,
              positionMint: pos.positionMint,
              lowerPrice: asym.newRange.lowerPrice,
              upperPrice: asym.newRange.upperPrice,
              solAmount: Number(pos.principalSol.toFixed(4)),
              rationale: `Asymmetric 100% SOL re-range [$${asym.newRange.lowerPrice}–$${asym.newRange.upperPrice}] selling 0 SOL at dip`,
            })
          );
        }
        cont.appendChild(card);
      }
    } catch (err) {
      statusEl.textContent = "Inspection error: " + err.message;
      showToast("Inspection failed", err.message, "error");
    }
  }

  // --- Copy MCP Snippets ---
  document.getElementById("copyHttpBtn").addEventListener("click", async () => {
    await navigator.clipboard.writeText(document.getElementById("httpSnippet").textContent);
    showToast("Copied Streamable HTTP MCP config");
  });
  document.getElementById("copyStdioBtn").addEventListener("click", async () => {
    await navigator.clipboard.writeText(document.getElementById("stdioSnippet").textContent);
    showToast("Copied Stdio MCP config");
  });

  // --- Wire Main Buttons ---
  async function refreshAll() {
    await loadConfig();
    await Promise.all([loadQueue(), loadSpotPill()]);
  }

  document.getElementById("refreshAllBtn").addEventListener("click", async () => {
    await refreshAll();
    showToast("Refreshed", "Synced latest config, market spot, and approval queue.");
  });
  document.getElementById("refreshQueueBtn").addEventListener("click", loadQueue);
  document.getElementById("inspectBtn").addEventListener("click", inspectWallet);
  document.getElementById("sampleWalletBtn").addEventListener("click", () => {
    document.getElementById("walletInput").value = SAMPLE_WALLET;
    inspectWallet();
  });

  refreshAll();
})();
