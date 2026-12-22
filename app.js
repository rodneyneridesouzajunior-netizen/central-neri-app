/* Central do Neri 2.0 — Cockpit Dual-Transport (Wi-Fi Local SSE <1ms + 5G Supabase Cloud) */
(() => {
  "use strict";

  const CLOUD_CONFIG = Object.freeze({
    SUPABASE_URL: "https://jjlaapuiombmuazmugrl.supabase.co",
    ANON_KEY: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImpqbGFhcHVpb21ibXVhem11Z3JsIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTc5NjgxMTcsImV4cCI6MjExMzU0NDExN30.1vpbz2LePgbgFZ9Md-MrAC5TiIpnXW-V1VMSsL9ySUg",
    HUB_ID: "casa-neri",
    SESSION_STORAGE_KEY: "central_neri_5g_session_v2",
  });

  const SCENE_LABELS = {
    idle: "Sala em Repouso",
    projector_only: "📽️ Só Projetor Ativo",
    start_cinema: "🎬 Cinema Mac 5.2.4 Ativo",
    resume_cinema: "🎬 Cinema Mac 5.2.4 Ativo",
    start_htpc: "🖥️ Cinema HTPC madVR Ativo",
    start_ps5_pro: "🎮 Jogos PS5 Pro 4K60 Boost",
    ps5_night: "🌙 Jogos PS5 Pro Noturno",
    popcorn: "🍿 Pausa Pipoca Ativa",
    open_stremio: "🟣 Stremio na Tela 120\"",
    open_tidal: "🎵 Música Hi-Fi 24-bit/192kHz",
    end_cinema: "Sala em Standby",
    end_ps5_pro: "Sala em Standby",
  };

  let transportMode = "detecting"; // "local" | "cloud"
  let currentState = {};
  let sseSource = null;
  let cloudPollTimer = null;
  let toastTimer = null;
  let volDragging = false;

  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));

  function showToast(msg, isError = false) {
    const el = $("#toast");
    if (!el) return;
    el.textContent = msg;
    el.style.borderColor = isError ? "#ef4444" : "#f5a623";
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.hidden = true;
    }, 3400);
  }

  function fmtNum(v, dec = 2) {
    return Number(v || 0).toLocaleString("pt-BR", {
      minimumFractionDigits: dec,
      maximumFractionDigits: dec,
    });
  }

  // -------------------- Supabase 5G Auth & REST Helpers --------------------

  function loadCloudSession() {
    try {
      const raw = localStorage.getItem(CLOUD_CONFIG.SESSION_STORAGE_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch (_) {
      return null;
    }
  }

  function saveCloudSession(sess) {
    try {
      if (!sess) localStorage.removeItem(CLOUD_CONFIG.SESSION_STORAGE_KEY);
      else localStorage.setItem(CLOUD_CONFIG.SESSION_STORAGE_KEY, JSON.stringify(sess));
    } catch (_) {}
  }

  async function ensureValidCloudToken() {
    const sess = loadCloudSession();
    if (!sess || !sess.access_token) return null;
    const nowSec = Math.floor(Date.now() / 1000);
    if (sess.expires_at && sess.expires_at - nowSec > 60) {
      return sess;
    }
    if (!sess.refresh_token) return null;
    try {
      const res = await fetch(`${CLOUD_CONFIG.SUPABASE_URL}/auth/v1/token?grant_type=refresh_token`, {
        method: "POST",
        headers: {
          apikey: CLOUD_CONFIG.ANON_KEY,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ refresh_token: sess.refresh_token }),
      });
      if (!res.ok) {
        saveCloudSession(null);
        return null;
      }
      const next = await res.json();
      saveCloudSession(next);
      return next;
    } catch (_) {
      return sess;
    }
  }

  async function loginCloud5G(email, password) {
    const res = await fetch(`${CLOUD_CONFIG.SUPABASE_URL}/auth/v1/token?grant_type=password`, {
      method: "POST",
      headers: {
        apikey: CLOUD_CONFIG.ANON_KEY,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ email: email.trim(), password }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.access_token) {
      throw new Error(data.error_description || data.msg || "E-mail ou senha inválidos.");
    }
    saveCloudSession(data);
    return data;
  }

  async function fetchCloudHubState() {
    const sess = await ensureValidCloudToken();
    if (!sess) {
      $("#login-overlay").hidden = false;
      return;
    }
    $("#login-overlay").hidden = true;
    $("#logout-wrap").hidden = false;

    const res = await fetch(
      `${CLOUD_CONFIG.SUPABASE_URL}/rest/v1/hub_state?hub_id=eq.${CLOUD_CONFIG.HUB_ID}&select=active_scene,online,lan_ip,heartbeat_at,state`,
      {
        headers: {
          apikey: CLOUD_CONFIG.ANON_KEY,
          Authorization: `Bearer ${sess.access_token}`,
        },
      }
    );
    if (res.status === 401) {
      saveCloudSession(null);
      $("#login-overlay").hidden = false;
      return;
    }
    const rows = await res.json().catch(() => []);
    if (Array.isArray(rows) && rows.length > 0) {
      const row = rows[0];
      const st = Object.assign({}, row.state || {}, {
        active_scene: row.active_scene,
        lan_ip: row.lan_ip,
        cloud: {
          enabled: true,
          connected: Boolean(row.online),
          heartbeat_at: row.heartbeat_at,
        },
      });
      renderState(st, "cloud");
    }
  }

  async function sendCloudCommand(target, action, payload) {
    const sess = await ensureValidCloudToken();
    if (!sess || !sess.user?.id) {
      $("#login-overlay").hidden = false;
      throw new Error("Faça login para enviar comandos via 5G.");
    }
    const insertRes = await fetch(`${CLOUD_CONFIG.SUPABASE_URL}/rest/v1/remote_commands`, {
      method: "POST",
      headers: {
        apikey: CLOUD_CONFIG.ANON_KEY,
        Authorization: `Bearer ${sess.access_token}`,
        "Content-Type": "application/json",
        Prefer: "return=representation",
      },
      body: JSON.stringify({
        owner_id: sess.user.id,
        hub_id: CLOUD_CONFIG.HUB_ID,
        target,
        action,
        payload: payload || {},
        source: "cockpit-5g",
      }),
    });
    const inserted = await insertRes.json().catch(() => []);
    if (!insertRes.ok || !Array.isArray(inserted) || !inserted[0]?.id) {
      throw new Error("Falha ao enfileirar comando 5G na nuvem.");
    }
    const cmdId = inserted[0].id;
    showToast("☁️ Comando 5G enviado para o Mac em casa…");

    // Aguarda confirmação real de execução do Mac (< 2.5s)
    for (let i = 0; i < 10; i++) {
      await new Promise((r) => setTimeout(r, 280));
      const chk = await fetch(
        `${CLOUD_CONFIG.SUPABASE_URL}/rest/v1/remote_commands?id=eq.${encodeURIComponent(cmdId)}&select=status,result_message`,
        {
          headers: {
            apikey: CLOUD_CONFIG.ANON_KEY,
            Authorization: `Bearer ${sess.access_token}`,
          },
        }
      );
      const rows = await chk.json().catch(() => []);
      const row = rows[0];
      if (row && (row.status === "done" || row.status === "error")) {
        showToast(row.result_message || (row.status === "done" ? "✅ Executado!" : "Falha"), row.status === "error");
        await fetchCloudHubState();
        return;
      }
    }
    await fetchCloudHubState();
  }

  // -------------------- Unified Command Sender --------------------

  async function sendCommand(target, action, payload = {}) {
    try {
      if (transportMode === "local") {
        const res = await fetch("/api/cmd", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ target, action, payload }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.ok === false) {
          showToast(data.error || "Não foi possível completar o comando.", true);
          return data;
        }
        showToast(data.message || "✅ Comando aplicado!");
        return data;
      }
      await sendCloudCommand(target, action, payload);
    } catch (err) {
      showToast(err.message || "Erro de conexão.", true);
    }
  }

  // -------------------- UI Renderer --------------------

  function renderPlugs(energy) {
    const host = $("#plugs-list");
    if (!host) return;
    const plugs = Array.isArray(energy.plugs) ? energy.plugs : [];
    if (!plugs.length) {
      host.innerHTML = `<p class="help-text">Nenhuma tomada sincronizada ainda. Clique em "Sincronizar Tuya/Mibo" acima.</p>`;
      return;
    }
    host.innerHTML = plugs
      .map((p) => {
        const isLocked = Boolean(p.inverter_lock);
        const isOn = Boolean(p.is_on);
        const online = p.online !== false;
        const lockBadge = isLocked ? `<span class="badge badge-lock">🛡️ Trava Inverter ${p.max_amps || 20}A</span>` : `<span class="badge">${p.max_amps || 10}A</span>`;
        const statusBadge = online
          ? `<span class="badge ${isOn ? "badge-ok" : ""}">${isOn ? "Ligada" : "Desligada"}</span>`
          : `<span class="badge">Aguardando Tuya</span>`;
        const toggleBtn = isLocked && isOn
          ? `<button class="btn btn-sm" disabled title="Protegida pela Trava Inverter: desligue o Ar na aba Clima">🔒 Protegida</button>`
          : `<button class="btn btn-sm ${isOn ? "" : "btn-gold"}" data-plug-toggle="${p.id}" data-next="${!isOn}">${isOn ? "Desligar" : "Ligar"}</button>`;

        return `
          <div class="plug-item">
            <div class="plug-info">
              <strong>${p.name || p.id} ${lockBadge} ${statusBadge}</strong>
              <div class="plug-meta">
                ${fmtNum(p.voltage_v || 220, 0)}V · ${fmtNum(p.current_a || 0, 2)}A · Hoje: ${fmtNum(p.today_kwh || 0, 3)} kWh (R$ ${fmtNum(p.today_brl || 0, 2)}) · Mês: R$ ${fmtNum(p.month_brl || 0, 2)}
              </div>
            </div>
            <div class="plug-metrics">
              <span class="plug-watts">${fmtNum(p.power_w || 0, 1)} W</span>
              ${toggleBtn}
            </div>
          </div>
        `;
      })
      .join("");
  }

  function renderState(st, mode) {
    if (!st || typeof st !== "object") return;
    currentState = st;

    const connPill = $("#conn-pill");
    if (mode === "local") {
      connPill.className = "pill pill-ok";
      connPill.textContent = "🟢 Wi-Fi Direto";
    } else {
      connPill.className = "pill pill-cloud";
      connPill.textContent = "☁️ 5G Nuvem";
    }

    const scene = String(st.active_scene || "idle");
    const popcornOn = Boolean(st.room?.popcorn_active || scene === "popcorn");
    $("#status-subtitle").textContent = SCENE_LABELS[scene] || `Cena: ${scene}`;

    // Highlight active quick button
    $$(".qbtn[data-scene]").forEach((btn) => {
      const sc = btn.dataset.scene;
      const active =
        (sc === "start_cinema" && (scene === "start_cinema" || scene === "resume_cinema")) ||
        (sc === "start_ps5_pro" && (scene === "start_ps5_pro" || scene === "ps5_night")) ||
        (sc === "projector_only" && scene === "projector_only") ||
        (sc === "start_htpc" && scene === "start_htpc") ||
        (sc === "popcorn" && popcornOn);
      btn.classList.toggle("is-active", active);
    });
    const popBtn = $("#qbtn-popcorn");
    if (popBtn) {
      popBtn.dataset.scene = popcornOn ? "resume_cinema" : "popcorn";
      popBtn.querySelector("strong").textContent = popcornOn ? "Retomar" : "Pipoca";
    }

    // Onkyo
    const onk = st.onkyo || {};
    const vol = Number.isFinite(Number(onk.volume_pct)) ? Math.round(Number(onk.volume_pct)) : null;
    $("#onkyo-sub").textContent = onk.online
      ? `${onk.power ? "Ligado" : "Standby"} · Entrada ${onk.input_name || onk.input_code || "--"} · ${onk.listening_mode || "Atmos"} · Dirac Slot ${onk.dirac_slot || 1}`
      : `Standby / Rede (${onk.ip || "192.168.15.3"})`;
    $("#onkyo-vol-text").textContent = vol !== null ? `${vol}%${onk.muted ? " (MUDO)" : ""}` : "--%";
    if (vol !== null && !volDragging) {
      $("#onkyo-vol-slider").value = String(vol);
    }
    const inCode = String(onk.input_code || "").toUpperCase();
    $("#in-htpc")?.classList.toggle("is-selected", inCode === "10");
    $("#in-ps5")?.classList.toggle("is-selected", inCode === "02");
    $("#in-mac")?.classList.toggle("is-selected", inCode === "01");
    [1, 2, 3].forEach((s) => {
      $(`#dirac-${s}`)?.classList.toggle("is-selected", Number(onk.dirac_slot) === s);
    });

    // Projector
    const proj = st.projector || {};
    const projOn = proj.screen_on === true || proj.connected === true;
    $("#proj-badge").textContent = proj.screen_on === true ? "Tela Ligada" : projOn ? "Online" : "Standby";
    $("#proj-badge").className = `badge ${proj.screen_on === true ? "badge-ok" : ""}`;
    const resHz = [proj.telemetry?.resolution, proj.telemetry?.refresh_hz].filter(Boolean).join(" @ ");
    $("#proj-sub").textContent = resHz || "Triplo Laser 4K · Keystone Salvo Protegido";

    // PS5 Pro & Player
    const ps5 = st.ps5 || {};
    const ps5Awake = Boolean(ps5.awake);
    $("#ps5-badge").textContent = ps5Awake ? "Ligado" : ps5.standby ? "Modo Repouso" : "Off/Standby";
    $("#ps5-badge").className = `badge ${ps5Awake ? "badge-ok" : ""}`;
    $("#ps5-sub").textContent = ps5.running_app_name
      ? `Jogando: ${ps5.running_app_name}`
      : `HDMI 2 · Zero-Delay 3000lm · Auto-CEC Off`;

    const pl = st.player || {};
    $("#player-sub").textContent = pl.running
      ? `🎞️ IINA: ${pl.title || "Reproduzindo"} (${pl.paused ? "Pausado" : "Tocando"})`
      : "🎞️ Player IINA / Stremio (Legenda PT-BR 1-Toque)";

    // Climate
    const clim = st.climate || {};
    const acOn = Boolean(clim.power);
    $("#ac-badge").textContent = acOn ? "Ligado" : "Desligado";
    $("#ac-badge").className = `badge ${acOn ? "badge-ok" : ""}`;
    $("#ac-temp-text").textContent = `${clim.target_temp_c || 21}°C`;
    const roomTemp = clim.room_temp_c ? `Ambiente: ${fmtNum(clim.room_temp_c, 1)}°C` : "LG Dual Inverter 22.000 BTUs";
    $("#ac-room-sensor").textContent = roomTemp;

    // Energy
    const en = st.energy || {};
    const totalW = Number(en.total_power_w || 0);
    const totalKw = Number(en.total_power_kw || totalW / 1000);
    $("#energy-pill").textContent = `⚡ ${fmtNum(totalW, 0)} W · R$ ${fmtNum(en.cost_per_hour_now_brl || 0, 2)}/h`;
    $("#kpi-kw").textContent = `${fmtNum(totalKw, 3)} kW`;
    $("#kpi-w").textContent = `${fmtNum(totalW, 1)} W instantâneos`;
    $("#kpi-cost-hr").textContent = `R$ ${fmtNum(en.cost_per_hour_now_brl || 0, 2)}/h`;
    $("#kpi-tariff-sub").textContent = `Tarifa R$ ${fmtNum(en.tariff_brl_kwh || 0.92, 2)}/kWh`;
    $("#kpi-today-brl").textContent = `R$ ${fmtNum(en.today_cost_brl || 0, 2)}`;
    $("#kpi-today-kwh").textContent = `${fmtNum(en.today_kwh || 0, 3)} kWh hoje`;
    $("#kpi-month-brl").textContent = `R$ ${fmtNum(en.month_cost_brl || 0, 2)}`;
    $("#kpi-month-kwh").textContent = `${fmtNum(en.month_kwh || 0, 3)} kWh no mês`;
    renderPlugs(en);

    // Cloud Status
    const cl = st.cloud || {};
    $("#cloud-badge").textContent = cl.connected ? "Sincronizado" : "Ponte Pronta";
    $("#cloud-badge").className = `badge ${cl.connected ? "badge-ok" : ""}`;
    if (st.lan_ip) {
      $("#cloud-sub").textContent = `Hub Mac (${st.lan_ip}:8780) conectado à Nuvem 5G`;
    }
  }

  // -------------------- Transport Bootstrapping --------------------

  function startLocalSSE() {
    transportMode = "local";
    $("#login-overlay").hidden = true;
    fetch("/api/status")
      .then((r) => r.json())
      .then((st) => renderState(st, "local"))
      .catch(() => {});

    if (sseSource) sseSource.close();
    sseSource = new EventSource("/api/stream");
    sseSource.onmessage = (ev) => {
      try {
        const data = JSON.parse(ev.data);
        renderState(data, "local");
      } catch (_) {}
    };
    sseSource.onerror = () => {
      // Fallback leve caso SSE reconecte
      setTimeout(() => {
        if (transportMode === "local") {
          fetch("/api/status")
            .then((r) => r.json())
            .then((st) => renderState(st, "local"))
            .catch(() => {});
        }
      }, 2500);
    };
  }

  function startCloud5GMode() {
    transportMode = "cloud";
    const installLink = $("#install-5g-profile");
    if (installLink) installLink.hidden = true;
    fetchCloudHubState();
    clearInterval(cloudPollTimer);
    cloudPollTimer = setInterval(() => {
      if (!document.hidden) fetchCloudHubState();
    }, 2500);
  }

  async function initTransport() {
    const isGithubPages = location.hostname.endsWith("github.io");
    if (isGithubPages) {
      startCloud5GMode();
      return;
    }
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 1200);
      const res = await fetch("/api/health", { signal: ctrl.signal, cache: "no-store" });
      clearTimeout(t);
      if (res.ok) {
        startLocalSSE();
        return;
      }
    } catch (_) {}
    startCloud5GMode();
  }

  // -------------------- Event Listeners --------------------

  document.addEventListener("click", (ev) => {
    const tabBtn = ev.target.closest(".tab[data-tab]");
    if (tabBtn) {
      const target = tabBtn.dataset.tab;
      $$(".tab").forEach((b) => {
        const active = b === tabBtn;
        b.classList.toggle("is-active", active);
        b.setAttribute("aria-selected", String(active));
      });
      $$(".tab-panel").forEach((p) => {
        const match = p.id === `tab-${target}`;
        p.hidden = !match;
        p.classList.toggle("is-active", match);
      });
      return;
    }

    const sceneBtn = ev.target.closest("[data-scene]");
    if (sceneBtn) {
      const sc = sceneBtn.dataset.scene;
      sendCommand("scene", sc, { scene: sc });
      return;
    }

    const plugBtn = ev.target.closest("[data-plug-toggle]");
    if (plugBtn) {
      const pid = plugBtn.dataset.plugToggle;
      const turnOn = plugBtn.dataset.next === "true";
      sendCommand("energy", "power", { plug_id: pid, on: turnOn });
      return;
    }

    const cmdBtn = ev.target.closest("[data-cmd]");
    if (cmdBtn) {
      const target = cmdBtn.dataset.cmd;
      const action = cmdBtn.dataset.action || cmdBtn.dataset.mode || "";
      const payload = {};
      if (cmdBtn.dataset.on !== undefined) payload.on = cmdBtn.dataset.on === "true";
      if (cmdBtn.dataset.delta !== undefined) payload.delta = Number(cmdBtn.dataset.delta);
      if (cmdBtn.dataset.code !== undefined) payload.code = cmdBtn.dataset.code;
      if (cmdBtn.dataset.slot !== undefined) payload.slot = Number(cmdBtn.dataset.slot);
      if (cmdBtn.dataset.mode !== undefined) payload.mode = cmdBtn.dataset.mode;
      if (cmdBtn.dataset.port !== undefined) payload.port = Number(cmdBtn.dataset.port);
      if (cmdBtn.dataset.key !== undefined) payload.key = cmdBtn.dataset.key;
      if (cmdBtn.dataset.name !== undefined) payload.name = cmdBtn.dataset.name;
      if (cmdBtn.dataset.preset !== undefined) payload.preset = cmdBtn.dataset.preset;
      sendCommand(target, action, payload);
    }
  });

  const volSlider = $("#onkyo-vol-slider");
  if (volSlider) {
    volSlider.addEventListener("pointerdown", () => { volDragging = true; });
    volSlider.addEventListener("input", () => {
      $("#onkyo-vol-text").textContent = `${volSlider.value}%`;
    });
    volSlider.addEventListener("change", () => {
      volDragging = false;
      sendCommand("onkyo", "volume_set", { pct: Number(volSlider.value) });
    });
  }

  $("#yt-form")?.addEventListener("submit", (ev) => {
    ev.preventDefault();
    const q = $("#yt-input").value.trim();
    if (!q) return;
    sendCommand("player", "open_youtube_4k", { query: q });
    $("#yt-input").value = "";
  });

  $("#tariff-form")?.addEventListener("submit", (ev) => {
    ev.preventDefault();
    const val = Number($("#tariff-input").value);
    if (val > 0) sendCommand("energy", "set_tariff", { tariff_brl_kwh: val });
  });

  $("#plug-config-form")?.addEventListener("submit", (ev) => {
    ev.preventDefault();
    sendCommand("energy", "configure", {
      plug_id: $("#p-id").value.trim(),
      name: $("#p-name").value.trim(),
      max_amps: Number($("#p-amps").value),
      inverter_lock: $("#p-lock").checked,
    });
    $("#p-id").value = "";
    $("#p-name").value = "";
  });

  $("#ps5-pair-form")?.addEventListener("submit", (ev) => {
    ev.preventDefault();
    sendCommand("ps5", "pair_remote_play", {
      account_id: $("#ps5-acc").value.trim(),
      pin: $("#ps5-pin").value.trim(),
    });
  });

  $("#login-form")?.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const errEl = $("#login-error");
    const btn = $("#login-btn");
    errEl.hidden = true;
    btn.disabled = true;
    btn.textContent = "Autenticando via 5G…";
    try {
      await loginCloud5G($("#login-email").value, $("#login-password").value);
      $("#login-overlay").hidden = true;
      await fetchCloudHubState();
      showToast("☁️ Conectado à Central do Neri 2.0 via 5G!");
    } catch (err) {
      errEl.textContent = err.message || "Falha no login.";
      errEl.hidden = false;
    } finally {
      btn.disabled = false;
      btn.textContent = "Conectar na Central via 5G";
    }
  });

  $("#logout-5g-btn")?.addEventListener("click", () => {
    saveCloudSession(null);
    $("#login-overlay").hidden = false;
  });

  initTransport();
})();
