/* Central do Neri 2.0 — Cockpit Dual-Transport (Wi-Fi Local SSE <1ms + 5G Supabase Cloud & Realtime) */
(() => {
  "use strict";

  const CLOUD_CONFIG = Object.freeze({
    SUPABASE_URL: "https://jjlaapuiombmuazmugrl.supabase.co",
    REALTIME_WS_URL: "wss://jjlaapuiombmuazmugrl.supabase.co/realtime/v1/websocket",
    ANON_KEY: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImpqbGFhcHVpb21ibXVhem11Z3JsIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTc5NjgxMTcsImV4cCI6MjExMzU0NDExN30.1vpbz2LePgbgFZ9Md-MrAC5TiIpnXW-V1VMSsL9ySUg",
    HUB_ID: "casa-neri",
    CLOUD_5G_URL: "https://rodneyneridesouzajunior-netizen.github.io/central-neri-app/",
    SESSION_STORAGE_KEY: "central_neri_5g_session_v2",
  });

  const SCENE_LABELS = Object.freeze({
    idle: "Sala em Repouso",
    projector_only: "📽️ Só Projetor Ativo (Sem Conflito)",
    start_cinema: "🎬 Cinema Mac 5.2.4 Ativo",
    resume_cinema: "🎬 Cinema Mac 5.2.4 Ativo",
    start_htpc: "🖥️ Cinema HTPC madVR Ativo",
    start_ps5_pro: "🎮 Jogos PS5 Pro 4K60 Boost",
    ps5_night: "🌙 Jogos PS5 Pro Noturno",
    popcorn: "🍿 Pausa Pipoca Ativa",
    open_stremio: "🟣 Stremio na Tela 120\"",
    open_tidal: "🎵 Música Hi-Fi 24-bit/192kHz",
    end_cinema: "Sala em Standby",
    end_ps5_pro: "Sala em Standby (Jogos Encerrados)",
  });

  let transportMode = "detecting"; // "local" | "cloud"
  let currentState = {};
  let sseSource = null;
  let cloudPollTimer = null;
  let cloudFetchPending = null;
  let realtimeSocket = null;
  let realtimeHeartbeatTimer = null;
  let realtimeConnected = false;
  let realtimeRefCounter = 1;
  let realtimeRefreshDebounce = null;
  let toastTimer = null;
  let volDragging = false;

  const hasDom = typeof document !== "undefined" && typeof document.querySelector === "function";
  const $ = (sel) => (hasDom ? document.querySelector(sel) : null);
  const $$ = (sel) => (hasDom ? Array.from(document.querySelectorAll(sel)) : []);

  function escapeHtml(value) {
    return String(value ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function showToast(msg, isError = false) {
    const el = $("#toast");
    if (!el) return;
    el.textContent = msg;
    el.style.borderColor = isError ? "#ef4444" : "#f5a623";
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.hidden = true;
    }, 3800);
  }

  function fmtNum(v, dec = 2) {
    return Number(v || 0).toLocaleString("pt-BR", {
      minimumFractionDigits: dec,
      maximumFractionDigits: dec,
    });
  }

  // -------------------- Pure View-Model & Energy 5G Helpers --------------------

  function nonNegativeFinite(val) {
    if (val === undefined || val === null || val === "" || typeof val === "boolean") return null;
    const n = Number(val);
    if (!Number.isFinite(n) || n < 0) return null;
    return n;
  }

  function normalizePlugPower(plug, fallbackPlug = null) {
    const hasOwnPower =
      plug &&
      typeof plug === "object" &&
      ((plug.power_w !== undefined && plug.power_w !== null) ||
        (plug.power_kw !== undefined && plug.power_kw !== null));

    const src = hasOwnPower ? plug : (fallbackPlug || plug || {});
    const wCand = nonNegativeFinite(src?.power_w);
    const kwCand = nonNegativeFinite(src?.power_kw);

    let powerW = 0;
    let powerKw = 0;
    if (wCand !== null && wCand > 0) {
      powerW = Number(wCand.toFixed(1));
      powerKw = kwCand !== null && kwCand > 0 ? Number(kwCand.toFixed(4)) : Number((powerW / 1000).toFixed(4));
    } else if (kwCand !== null && kwCand > 0) {
      powerKw = Number(kwCand.toFixed(4));
      powerW = Number((powerKw * 1000).toFixed(1));
    }

    return { power_w: powerW, power_kw: powerKw };
  }

  function computePlugPowerKw(plug) {
    return normalizePlugPower(plug).power_kw;
  }

  function mergeCloudEnergyState(hubEnergy, plugRows) {
    const base = hubEnergy && typeof hubEnergy === "object" ? Object.assign({}, hubEnergy) : {};
    const hubPlugs = Array.isArray(base.plugs) ? base.plugs : [];
    const rows = Array.isArray(plugRows) ? plugRows : [];

    const firstRowTariff = rows.find((r) => Number(r?.tariff_brl_kwh) > 0)?.tariff_brl_kwh;
    const tariff = nonNegativeFinite(base.tariff_brl_kwh) || nonNegativeFinite(firstRowTariff) || 0.92;

    const byId = new Map();
    hubPlugs.forEach((p) => {
      if (!p || !p.id) return;
      const normPower = normalizePlugPower(p);
      const todayKwh = nonNegativeFinite(p.today_kwh) ?? 0;
      const monthKwh = nonNegativeFinite(p.month_kwh) ?? 0;
      const totalKwh = nonNegativeFinite(p.total_kwh) ?? 0;
      const rowTariff = nonNegativeFinite(p.tariff_brl_kwh) || tariff;
      byId.set(
        String(p.id),
        Object.assign({}, p, {
          id: String(p.id),
          power_w: normPower.power_w,
          power_kw: normPower.power_kw,
          voltage_v: nonNegativeFinite(p.voltage_v) ?? 220,
          current_a: nonNegativeFinite(p.current_a) ?? 0,
          today_kwh: Number(todayKwh.toFixed(4)),
          month_kwh: Number(monthKwh.toFixed(4)),
          total_kwh: Number(totalKwh.toFixed(4)),
          today_brl: Number((todayKwh * rowTariff).toFixed(2)),
          month_brl: Number((monthKwh * rowTariff).toFixed(2)),
        })
      );
    });

    rows.forEach((r) => {
      if (!r || !r.id) return;
      const id = String(r.id);
      const prev = byId.get(id) || {};
      const normPower = normalizePlugPower(r, prev);
      const todayKwh =
        r.today_kwh !== undefined && r.today_kwh !== null
          ? (nonNegativeFinite(r.today_kwh) ?? 0)
          : (nonNegativeFinite(prev.today_kwh) ?? 0);
      const monthKwh =
        r.month_kwh !== undefined && r.month_kwh !== null
          ? (nonNegativeFinite(r.month_kwh) ?? 0)
          : (nonNegativeFinite(prev.month_kwh) ?? 0);
      const totalKwh =
        r.total_kwh !== undefined && r.total_kwh !== null
          ? (nonNegativeFinite(r.total_kwh) ?? 0)
          : (nonNegativeFinite(prev.total_kwh) ?? 0);
      const voltageV =
        r.voltage_v !== undefined && r.voltage_v !== null
          ? (nonNegativeFinite(r.voltage_v) ?? 220)
          : (nonNegativeFinite(prev.voltage_v) ?? 220);
      const currentA =
        r.current_a !== undefined && r.current_a !== null
          ? (nonNegativeFinite(r.current_a) ?? 0)
          : (nonNegativeFinite(prev.current_a) ?? 0);
      const rowTariff = nonNegativeFinite(r.tariff_brl_kwh) || tariff || 0.92;

      byId.set(id, Object.assign({}, prev, r, {
        id,
        power_w: normPower.power_w,
        power_kw: normPower.power_kw,
        voltage_v: voltageV,
        current_a: currentA,
        today_kwh: Number(todayKwh.toFixed(4)),
        month_kwh: Number(monthKwh.toFixed(4)),
        total_kwh: Number(totalKwh.toFixed(4)),
        today_brl: Number((todayKwh * rowTariff).toFixed(2)),
        month_brl: Number((monthKwh * rowTariff).toFixed(2)),
      }));
    });

    const mergedPlugs = Array.from(byId.values()).sort((a, b) => {
      const lockDiff = Number(Boolean(b.inverter_lock)) - Number(Boolean(a.inverter_lock));
      if (lockDiff !== 0) return lockDiff;
      return String(a.name || a.id).localeCompare(String(b.name || b.id), "pt-BR");
    });

    if (mergedPlugs.length === 0) {
      const baseW = nonNegativeFinite(base.total_power_w) ?? 0;
      const baseKw = nonNegativeFinite(base.total_power_kw) ?? Number((baseW / 1000).toFixed(3));
      return Object.assign(base, {
        tariff_brl_kwh: tariff,
        total_power_w: Number(baseW.toFixed(1)),
        total_power_kw: Number(baseKw.toFixed(3)),
        plugs_count: 0,
        plugs: [],
      });
    }

    const totalW = Number(
      mergedPlugs.reduce((acc, p) => acc + (nonNegativeFinite(p.power_w) ?? 0), 0).toFixed(1)
    );
    const totalKw = Number(
      mergedPlugs.reduce((acc, p) => acc + computePlugPowerKw(p), 0).toFixed(3)
    );
    const todayKwh = Number(
      mergedPlugs.reduce((acc, p) => acc + (nonNegativeFinite(p.today_kwh) ?? 0), 0).toFixed(3)
    );
    const monthKwh = Number(
      mergedPlugs.reduce((acc, p) => acc + (nonNegativeFinite(p.month_kwh) ?? 0), 0).toFixed(3)
    );

    return Object.assign(base, {
      tariff_brl_kwh: tariff,
      total_power_w: totalW,
      total_power_kw: totalKw,
      today_kwh: todayKwh,
      today_cost_brl: Number((todayKwh * tariff).toFixed(2)),
      month_kwh: monthKwh,
      month_cost_brl: Number((monthKwh * tariff).toFixed(2)),
      cost_per_hour_now_brl: Number((totalKw * tariff).toFixed(2)),
      plugs_count: mergedPlugs.length,
      plugs: mergedPlugs,
    });
  }

  function renderPlugsMarkup(energy) {
    const plugs = Array.isArray(energy?.plugs) ? energy.plugs : [];
    if (!plugs.length) {
      return `<p class="help-text">Nenhuma tomada sincronizada ainda. Clique em "Sincronizar Tuya/Mibo" acima.</p>`;
    }
    return plugs
      .map((p) => {
        const isLocked = Boolean(p.inverter_lock);
        const isOn = Boolean(p.is_on);
        const online = p.online !== false;
        const amps = Number(p.max_amps || (isLocked ? 20 : 10));
        const normPower = normalizePlugPower(p);
        const powerW = normPower.power_w;
        const powerKw = normPower.power_kw;
        const pidSafe = escapeHtml(p.id);
        const nameSafe = escapeHtml(p.name || p.id);
        const roomSafe = escapeHtml(p.room || "Sala");
        const providerSafe = escapeHtml(p.provider || "tuya");

        const lockBadge = isLocked
          ? `<span class="badge badge-lock">🛡️ Trava Inverter ${amps}A</span>`
          : `<span class="badge">${amps}A</span>`;
        const statusBadge = online
          ? `<span class="badge ${isOn ? "badge-ok" : ""}">${isOn ? "Ligada" : "Desligada"}</span>`
          : `<span class="badge badge-warn">Aguardando Tuya</span>`;
        const toggleBtn = isLocked && isOn
          ? `<button class="btn btn-sm" disabled title="Protegida pela Trava Inverter: desligue o Ar na aba Clima">🔒 Protegida</button>`
          : `<button class="btn btn-sm ${isOn ? "" : "btn-gold"}" data-plug-toggle="${pidSafe}" data-next="${!isOn}">${isOn ? "Desligar" : "Ligar"}</button>`;

        return `
          <div class="plug-item ${isLocked ? "is-locked" : ""}" data-plug-id="${pidSafe}">
            <div class="plug-info">
              <strong>${nameSafe} ${lockBadge} ${statusBadge}</strong>
              <div class="plug-meta">
                ${roomSafe} · ${fmtNum(p.voltage_v || 220, 0)}V · ${fmtNum(p.current_a || 0, 2)}A · Hoje: ${fmtNum(p.today_kwh || 0, 3)} kWh (R$ ${fmtNum(p.today_brl || 0, 2)}) · Mês: R$ ${fmtNum(p.month_brl || 0, 2)} · <small>${providerSafe}</small>
              </div>
            </div>
            <div class="plug-metrics">
              <div class="plug-power-col">
                <span class="plug-kw">${fmtNum(powerKw, 3)} kW</span>
                <span class="plug-watts">${fmtNum(powerW, 1)} W</span>
              </div>
              ${toggleBtn}
            </div>
          </div>
        `;
      })
      .join("");
  }

  function buildAntiCecViewModel(st) {
    const anti = st?.anti_cec && typeof st.anti_cec === "object" ? st.anti_cec : {};
    const hasData = "anti_cec_locked" in (st || {}) || "locked" in anti;
    const locked = Boolean("anti_cec_locked" in (st || {}) ? st.anti_cec_locked : anti.locked);
    const ps5AutoDs = Boolean(
      "auto_dualsense" in (st || {}) ? st.auto_dualsense : (anti.ps5_auto_dualsense ?? st?.ps5?.auto_dualsense)
    );
    const onkyoOnline = Boolean(anti.onkyo_online ?? st?.onkyo?.online);
    const onkyoCec = anti.onkyo_hdmi_cec !== undefined ? anti.onkyo_hdmi_cec : st?.onkyo?.hdmi_cec;
    const onkyoArc = String(anti.onkyo_hdmi_arc ?? st?.onkyo?.hdmi_arc ?? "");
    const projConnected = Boolean(anti.projector_connected ?? st?.projector?.connected);
    const projCecOff = anti.projector_cec_auto_wake_disabled !== undefined
      ? anti.projector_cec_auto_wake_disabled
      : st?.projector?.cec_auto_wake_disabled;

    if (!hasData) {
      return {
        badgeText: "Verificando…",
        badgeClass: "badge",
        subtitle: "Aguardando leitura real de Anti-CEC/ARC…",
        dualsenseHtml: "<strong>Guardião Auto-DualSense:</strong> Verificando…",
        onkyoHtml: "<strong>Onkyo CEC / ARC:</strong> Verificando…",
        projectorHtml: "<strong>Projetor Vidda CEC:</strong> Verificando…",
      };
    }

    const dualsenseText = ps5AutoDs
      ? "Ativo (atenção: pode acionar cena ao ligar DualSense)"
      : "Desativado (não rouba cena por CEC)";
    const onkyoText = !onkyoOnline
      ? "Onkyo offline/standby na rede (preservando Dirac DLBC)"
      : `CEC ${onkyoCec === false ? "Off" : onkyoCec === true ? "On" : "--"} · ARC ${escapeHtml(onkyoArc || "off")}`;
    const projText = !projConnected
      ? "Projetor em standby (ADB offline)"
      : projCecOff === true
        ? "Auto-wake CEC desativado (Keystone preservado)"
        : "CEC ativo no projetor (clique em Reaplicar Trava)";

    return {
      badgeText: locked ? "Trava Ativa" : "Atenção CEC",
      badgeClass: `badge ${locked ? "badge-ok" : "badge-warn"}`,
      subtitle: locked
        ? "Leitura real confirmada: cenas isoladas sem cascata HDMI-CEC/ARC"
        : "Trava parcial — reaplique a blindagem Anti-CEC se algum aparelho religou CEC/ARC",
      dualsenseHtml: `<strong>Guardião Auto-DualSense:</strong> ${escapeHtml(dualsenseText)}`,
      onkyoHtml: `<strong>Onkyo CEC / ARC:</strong> ${escapeHtml(onkyoText)}`,
      projectorHtml: `<strong>Projetor Vidda CEC:</strong> ${escapeHtml(projText)}`,
    };
  }

  function buildMatterViewModel(st, mode = "local") {
    const m = st?.matter && typeof st.matter === "object" ? st.matter : {};
    const running = Boolean(m.running);
    const commissioned = Boolean(m.commissioned);
    const devices = Array.isArray(m.devices) ? m.devices : [];
    const manualCode = String(m.manual_pairing_code || "");
    const qrPayload = String(m.qr_code_payload || "");
    const rawSvgUrl = String(m.qr_svg_url || "");
    const qrImgUrl = rawSvgUrl && (mode === "local" || rawSvgUrl.startsWith("http")) ? rawSvgUrl : "";

    if (!running && !manualCode && !qrPayload) {
      return {
        badgeText: "Offline",
        badgeClass: "badge badge-danger",
        subtitle: "Ponte Matter parada no Mac.",
        showPairingBox: false,
        manualCode: "--",
        hint: "Inicie a Central pelo start_central.sh para ativar os endpoints Alexa Matter.",
        qrImgUrl: "",
        qrPayload: "",
      };
    }

    const badgeText = commissioned ? "Comissionada" : running ? "Aguardando Pareamento" : "Parada";
    const badgeClass = `badge ${commissioned ? "badge-ok" : running ? "badge-warn" : "badge-danger"}`;
    const subtitle = `Porta ${m.port || 5540} · ${devices.length || 17} dispositivos Alexa Matter`;

    return {
      badgeText,
      badgeClass,
      subtitle,
      showPairingBox: Boolean(manualCode || qrPayload || m.pairing_hint),
      manualCode: manualCode || "--",
      hint: String(
        m.pairing_hint ||
          (commissioned
            ? "Ponte Matter comissionada e ativa na Alexa."
            : "Na Alexa: Dispositivos → + → Adicionar Dispositivo → Matter → Ler QR Code ou usar código numérico.")
      ),
      qrImgUrl,
      qrPayload,
    };
  }

  function buildPs5SettingsViewModel(st) {
    const ps5 = st?.ps5 && typeof st.ps5 === "object" ? st.ps5 : {};
    const ip = String(ps5.ip || "192.168.15.4");
    const powerState = String(ps5.power_state || "offline");
    const wakePaired = Boolean(ps5.wake_paired);
    const requiresPin = ps5.requires_pin_pairing !== undefined ? Boolean(ps5.requires_pin_pairing) : !wakePaired;

    const stateLabel = ps5.awake
      ? "Ligado"
      : ps5.standby
        ? "Modo Repouso"
        : ps5.discovered
          ? powerState
          : "Offline / Não detectado";

    const badgeText = requiresPin ? "PIN Pendente" : wakePaired ? stateLabel : "Verificando";
    const badgeClass = `badge ${requiresPin ? "badge-warn" : ps5.awake ? "badge-ok" : ""}`;
    const subtitle = `IP ${ip} · Estado: ${stateLabel} · ${wakePaired ? "Remote Play Pareado (:9295)" : "Sem vínculo PIN (:9295)"}`;

    let diagMessage = "";
    let diagWarn = false;
    if (requiresPin) {
      diagWarn = true;
      diagMessage =
        "PS5 Pro ainda não pareado com PIN de 8 dígitos (:9295). Sem o vínculo único, o botão Desligar Jogos desliga Projetor/Onkyo/Ar, mas não coloca o console em repouso pela rede.";
    } else if (wakePaired) {
      diagWarn = false;
      diagMessage = `PS5 Pro pareado e pronto para ligar (DDP :9302) e entrar em repouso (Remote Play :9295) em ${ip}.`;
    }

    return {
      badgeText,
      badgeClass,
      subtitle,
      diagMessage,
      diagWarn,
      openPairingForm: requiresPin,
    };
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
    if (cloudFetchPending) return cloudFetchPending;
    cloudFetchPending = (async () => {
      const sess = await ensureValidCloudToken();
      if (!sess) {
        const loginOv = $("#login-overlay");
        if (loginOv) loginOv.hidden = false;
        stopCloudRealtime();
        return;
      }
      const loginOv = $("#login-overlay");
      if (loginOv) loginOv.hidden = true;
      const logoutWrap = $("#logout-wrap");
      if (logoutWrap) logoutWrap.hidden = false;

      if (!realtimeSocket && typeof WebSocket === "function") {
        startCloudRealtime(sess);
      }

      const headers = {
        apikey: CLOUD_CONFIG.ANON_KEY,
        Authorization: `Bearer ${sess.access_token}`,
      };
      const ownerFilter = sess.user?.id ? `owner_id=eq.${encodeURIComponent(sess.user.id)}&` : "";

      const [hubRes, plugsRes] = await Promise.all([
        fetch(
          `${CLOUD_CONFIG.SUPABASE_URL}/rest/v1/hub_state?hub_id=eq.${CLOUD_CONFIG.HUB_ID}&select=active_scene,online,lan_ip,heartbeat_at,state`,
          { headers }
        ),
        fetch(
          `${CLOUD_CONFIG.SUPABASE_URL}/rest/v1/energy_plugs?${ownerFilter}select=id,owner_id,name,room,category,max_amps,inverter_lock,tariff_brl_kwh,is_on,online,power_w,power_kw,voltage_v,current_a,today_kwh,month_kwh,total_kwh,provider,updated_at&order=inverter_lock.desc,name.asc`,
          { headers }
        ).catch(() => null),
      ]);

      if (hubRes.status === 401 || (plugsRes && plugsRes.status === 401)) {
        saveCloudSession(null);
        stopCloudRealtime();
        if (loginOv) loginOv.hidden = false;
        return;
      }

      const rows = await hubRes.json().catch(() => []);
      const plugRows = plugsRes && plugsRes.ok ? await plugsRes.json().catch(() => []) : [];
      const row = Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
      const baseState = row?.state && typeof row.state === "object" ? row.state : {};
      const mergedEnergy = mergeCloudEnergyState(baseState.energy, plugRows);

      if (row || (Array.isArray(plugRows) && plugRows.length > 0)) {
        const st = Object.assign({}, baseState, {
          active_scene: row?.active_scene || baseState.active_scene || "idle",
          lan_ip: row?.lan_ip || baseState.lan_ip || "",
          energy: mergedEnergy,
          cloud: {
            enabled: true,
            connected: Boolean(row?.online),
            realtime: realtimeConnected,
            heartbeat_at: row?.heartbeat_at || null,
          },
        });
        renderState(st, "cloud");
      }
    })().finally(() => {
      cloudFetchPending = null;
    });
    return cloudFetchPending;
  }

  function stopCloudRealtime() {
    realtimeConnected = false;
    clearInterval(realtimeHeartbeatTimer);
    realtimeHeartbeatTimer = null;
    clearTimeout(realtimeRefreshDebounce);
    realtimeRefreshDebounce = null;
    if (realtimeSocket) {
      try {
        realtimeSocket.close();
      } catch (_) {}
      realtimeSocket = null;
    }
  }

  function scheduleRealtimeRefresh() {
    clearTimeout(realtimeRefreshDebounce);
    realtimeRefreshDebounce = setTimeout(() => {
      if (transportMode === "cloud") {
        fetchCloudHubState().catch(() => {});
      }
    }, 150);
  }

  function startCloudRealtime(sess) {
    if (typeof WebSocket !== "function" || !sess?.access_token) return;
    if (realtimeSocket && (realtimeSocket.readyState === 0 || realtimeSocket.readyState === 1)) {
      return;
    }
    try {
      const wsUrl = `${CLOUD_CONFIG.REALTIME_WS_URL}?apikey=${encodeURIComponent(CLOUD_CONFIG.ANON_KEY)}&vsn=1.0.0`;
      const ws = new WebSocket(wsUrl);
      realtimeSocket = ws;

      const sendFrame = (topic, event, payload) => {
        if (ws.readyState !== 1) return;
        ws.send(JSON.stringify({
          topic,
          event,
          payload,
          ref: String(realtimeRefCounter++),
        }));
      };

      const joinTable = (table) => {
        const topic = `realtime:public:${table}`;
        sendFrame(topic, "phx_join", {
          config: {
            broadcast: { self: false },
            presence: { key: "" },
            postgres_changes: [{ event: "*", schema: "public", table }],
          },
          access_token: sess.access_token,
        });
      };

      ws.onopen = () => {
        realtimeConnected = true;
        joinTable("hub_state");
        joinTable("energy_plugs");
        clearInterval(realtimeHeartbeatTimer);
        realtimeHeartbeatTimer = setInterval(() => {
          sendFrame("phoenix", "heartbeat", {});
        }, 25000);
      };

      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(ev.data);
          if (msg?.event === "postgres_changes") {
            scheduleRealtimeRefresh();
          }
        } catch (_) {}
      };

      ws.onclose = () => {
        realtimeConnected = false;
        if (realtimeSocket === ws) realtimeSocket = null;
        clearInterval(realtimeHeartbeatTimer);
        realtimeHeartbeatTimer = null;
      };

      ws.onerror = () => {
        realtimeConnected = false;
      };
    } catch (_) {
      realtimeConnected = false;
    }
  }

  async function sendCloudCommand(target, action, payload) {
    const sess = await ensureValidCloudToken();
    if (!sess || !sess.user?.id) {
      const loginOv = $("#login-overlay");
      if (loginOv) loginOv.hidden = false;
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

    // Aguarda confirmação real de execução do Mac (< 3s)
    for (let i = 0; i < 12; i++) {
      await new Promise((r) => setTimeout(r, 260));
      const chk = await fetch(
        `${CLOUD_CONFIG.SUPABASE_URL}/rest/v1/remote_commands?id=eq.${encodeURIComponent(cmdId)}&select=status,result_message,result_data`,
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
        const resData = row.result_data && typeof row.result_data === "object" ? row.result_data : {};
        handleCommandFeedback(resData);
        showToast(row.result_message || (row.status === "done" ? "✅ Executado!" : "Falha"), row.status === "error");
        await fetchCloudHubState();
        return resData;
      }
    }
    await fetchCloudHubState();
    return { ok: true, pending: true };
  }

  function handleCommandFeedback(data) {
    if (!data || typeof data !== "object") return;
    if (data.ps5_requires_pin_pairing || data.requires_pin_pairing) {
      const details = $("#ps5-pair-details");
      if (details) details.open = true;
    }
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
        handleCommandFeedback(data);
        if (!res.ok || data.ok === false) {
          showToast(data.error || "Não foi possível completar o comando.", true);
          return data;
        }
        showToast(data.message || "✅ Comando aplicado!");
        return data;
      }
      return await sendCloudCommand(target, action, payload);
    } catch (err) {
      showToast(err.message || "Erro de conexão.", true);
      return { ok: false, error: err.message };
    }
  }

  // -------------------- UI Renderer --------------------

  function renderPlugs(energy) {
    const host = $("#plugs-list");
    if (!host) return;
    host.innerHTML = renderPlugsMarkup(energy);
  }

  function renderState(st, mode) {
    if (!st || typeof st !== "object") return;
    currentState = st;

    const connPill = $("#conn-pill");
    if (connPill) {
      if (mode === "local") {
        connPill.className = "pill pill-ok";
        connPill.textContent = "🟢 Wi-Fi Direto";
      } else {
        connPill.className = "pill pill-cloud";
        connPill.textContent = st.cloud?.realtime ? "☁️ 5G Realtime" : "☁️ 5G Nuvem";
      }
    }

    const scene = String(st.active_scene || "idle");
    const popcornOn = Boolean(st.room?.popcorn_active || scene === "popcorn");
    const subEl = $("#status-subtitle");
    if (subEl) subEl.textContent = SCENE_LABELS[scene] || `Cena: ${scene}`;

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
      const strong = popBtn.querySelector("strong");
      if (strong) strong.textContent = popcornOn ? "Retomar" : "Pipoca";
    }

    // Onkyo
    const onk = st.onkyo || {};
    const vol = Number.isFinite(Number(onk.volume_pct)) ? Math.round(Number(onk.volume_pct)) : null;
    if ($("#onkyo-sub")) {
      $("#onkyo-sub").textContent = onk.online
        ? `${onk.power ? "Ligado" : "Standby"} · Entrada ${onk.input_name || onk.input_code || "--"} · ${onk.listening_mode || "Atmos"} · Dirac Slot ${onk.dirac_slot || 1}`
        : `Standby / Rede (${onk.ip || "192.168.15.3"})`;
    }
    if ($("#onkyo-vol-text")) {
      $("#onkyo-vol-text").textContent = vol !== null ? `${vol}%${onk.muted ? " (MUDO)" : ""}` : "--%";
    }
    if (vol !== null && !volDragging && $("#onkyo-vol-slider")) {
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
    if ($("#proj-badge")) {
      $("#proj-badge").textContent = proj.screen_on === true ? "Tela Ligada" : projOn ? "Online" : "Standby";
      $("#proj-badge").className = `badge ${proj.screen_on === true ? "badge-ok" : ""}`;
    }
    const resHz = [proj.telemetry?.resolution, proj.telemetry?.refresh_hz].filter(Boolean).join(" @ ");
    if ($("#proj-sub")) {
      $("#proj-sub").textContent = resHz || "Triplo Laser 4K · Keystone Salvo Protegido";
    }

    // PS5 Pro & Player
    const ps5 = st.ps5 || {};
    const ps5Awake = Boolean(ps5.awake);
    if ($("#ps5-badge")) {
      $("#ps5-badge").textContent = ps5Awake ? "Ligado" : ps5.standby ? "Modo Repouso" : "Offline";
      $("#ps5-badge").className = `badge ${ps5Awake ? "badge-ok" : ""}`;
    }
    if ($("#ps5-sub")) {
      $("#ps5-sub").textContent = ps5.running_app_name
        ? `Jogando: ${ps5.running_app_name} (${ps5.ip || "192.168.15.4"})`
        : `IP ${ps5.ip || "192.168.15.4"} · ${ps5.wake_paired ? "Pareado :9295" : "PIN Pendente :9295"} · HDMI 2`;
    }
    const ps5PinAlert = $("#ps5-pin-alert");
    if (ps5PinAlert) {
      const needsPin = ps5.requires_pin_pairing !== undefined ? Boolean(ps5.requires_pin_pairing) : !ps5.wake_paired;
      ps5PinAlert.hidden = !needsPin;
      if (needsPin) {
        ps5PinAlert.textContent = "🔑 PS5 Pro sem vínculo PIN (:9295). Informe o PIN de 8 dígitos na aba Ajustes para repouso e wake-up automático.";
      }
    }

    const pl = st.player || {};
    if ($("#player-sub")) {
      $("#player-sub").textContent = pl.running
        ? `🎞️ IINA: ${pl.title || "Reproduzindo"} (${pl.paused ? "Pausado" : "Tocando"})`
        : "🎞️ Player IINA / Stremio (Legenda PT-BR 1-Toque)";
    }

    // Climate
    const clim = st.climate || {};
    const acOn = Boolean(clim.power);
    if ($("#ac-badge")) {
      $("#ac-badge").textContent = acOn ? "Ligado" : "Desligado";
      $("#ac-badge").className = `badge ${acOn ? "badge-ok" : ""}`;
    }
    if ($("#ac-temp-text")) {
      $("#ac-temp-text").textContent = `${clim.target_temp_c || 21}°C`;
    }
    const roomTemp = clim.room_temp_c ? `Ambiente: ${fmtNum(clim.room_temp_c, 1)}°C` : "LG Dual Inverter 22.000 BTUs";
    if ($("#ac-room-sensor")) {
      $("#ac-room-sensor").textContent = roomTemp;
    }

    // Energy (kW por tomada + kW total + Tuya diagnostics)
    const en = st.energy || {};
    const totalW = nonNegativeFinite(en.total_power_w) ?? 0;
    const totalKw = nonNegativeFinite(en.total_power_kw) ?? Number((totalW / 1000).toFixed(3));
    if ($("#energy-pill")) {
      $("#energy-pill").textContent = `⚡ ${fmtNum(totalKw, 3)} kW · R$ ${fmtNum(en.cost_per_hour_now_brl || 0, 2)}/h`;
    }
    if ($("#kpi-kw")) $("#kpi-kw").textContent = `${fmtNum(totalKw, 3)} kW`;
    if ($("#kpi-w")) $("#kpi-w").textContent = `${fmtNum(totalW, 1)} W instantâneos`;
    if ($("#kpi-cost-hr")) $("#kpi-cost-hr").textContent = `R$ ${fmtNum(en.cost_per_hour_now_brl || 0, 2)}/h`;
    if ($("#kpi-tariff-sub")) $("#kpi-tariff-sub").textContent = `Tarifa R$ ${fmtNum(en.tariff_brl_kwh || 0.92, 2)}/kWh`;
    if ($("#kpi-today-brl")) $("#kpi-today-brl").textContent = `R$ ${fmtNum(en.today_cost_brl || 0, 2)}`;
    if ($("#kpi-today-kwh")) $("#kpi-today-kwh").textContent = `${fmtNum(en.today_kwh || 0, 3)} kWh hoje`;
    if ($("#kpi-month-brl")) $("#kpi-month-brl").textContent = `R$ ${fmtNum(en.month_cost_brl || 0, 2)}`;
    if ($("#kpi-month-kwh")) $("#kpi-month-kwh").textContent = `${fmtNum(en.month_kwh || 0, 3)} kWh no mês`;

    const diag = en.tuya_diagnostics || {};
    const diagBanner = $("#tuya-diag-banner");
    if (diagBanner) {
      if (diag.message) {
        diagBanner.hidden = false;
        const isWarn = diag.requires_qr_reauth || (diag.status_code && diag.status_code !== "ok");
        diagBanner.className = `diag-banner ${isWarn ? "diag-warn" : "diag-ok"}`;
        diagBanner.textContent = diag.message;
      } else {
        diagBanner.hidden = true;
      }
    }
    renderPlugs(en);

    // Anti-CEC & HDMI Guard (100% dinâmico)
    const antiVm = buildAntiCecViewModel(st);
    if ($("#anti-cec-badge")) {
      $("#anti-cec-badge").textContent = antiVm.badgeText;
      $("#anti-cec-badge").className = antiVm.badgeClass;
    }
    if ($("#anti-cec-sub")) $("#anti-cec-sub").textContent = antiVm.subtitle;
    if ($("#anti-cec-dualsense")) $("#anti-cec-dualsense").innerHTML = antiVm.dualsenseHtml;
    if ($("#anti-cec-onkyo")) $("#anti-cec-onkyo").innerHTML = antiVm.onkyoHtml;
    if ($("#anti-cec-proj")) $("#anti-cec-proj").innerHTML = antiVm.projectorHtml;

    // Matter Bridge / Alexa
    const matterVm = buildMatterViewModel(st, mode);
    if ($("#matter-badge")) {
      $("#matter-badge").textContent = matterVm.badgeText;
      $("#matter-badge").className = matterVm.badgeClass;
    }
    if ($("#matter-sub")) $("#matter-sub").textContent = matterVm.subtitle;
    if ($("#matter-pairing-box")) $("#matter-pairing-box").hidden = !matterVm.showPairingBox;
    if ($("#matter-manual-code")) $("#matter-manual-code").textContent = matterVm.manualCode;
    if ($("#matter-hint")) $("#matter-hint").textContent = matterVm.hint;
    if ($("#matter-payload-text")) {
      $("#matter-payload-text").textContent = matterVm.qrPayload ? `QR Payload: ${matterVm.qrPayload}` : "";
    }
    const qrWrap = $("#matter-qr-wrap");
    const qrImg = $("#matter-qr-img");
    if (qrWrap && qrImg) {
      if (matterVm.qrImgUrl) {
        qrImg.src = matterVm.qrImgUrl;
        qrWrap.hidden = false;
      } else {
        qrWrap.hidden = true;
      }
    }

    // PS5 Pro Settings (status real + PIN 8 dígitos)
    const ps5Vm = buildPs5SettingsViewModel(st);
    if ($("#ps5-settings-badge")) {
      $("#ps5-settings-badge").textContent = ps5Vm.badgeText;
      $("#ps5-settings-badge").className = ps5Vm.badgeClass;
    }
    if ($("#ps5-settings-sub")) $("#ps5-settings-sub").textContent = ps5Vm.subtitle;
    const ps5Diag = $("#ps5-settings-diag");
    if (ps5Diag) {
      if (ps5Vm.diagMessage) {
        ps5Diag.hidden = false;
        ps5Diag.className = `diag-banner ${ps5Vm.diagWarn ? "diag-warn" : "diag-ok"}`;
        ps5Diag.textContent = ps5Vm.diagMessage;
      } else {
        ps5Diag.hidden = true;
      }
    }

    // Cloud Status
    const cl = st.cloud || {};
    if ($("#cloud-badge")) {
      $("#cloud-badge").textContent = cl.connected ? "Sincronizado" : "Ponte Pronta";
      $("#cloud-badge").className = `badge ${cl.connected ? "badge-ok" : ""}`;
    }
    if ($("#cloud-sub") && st.lan_ip) {
      $("#cloud-sub").textContent = `Hub Mac (${st.lan_ip}:8780) conectado ao Supabase ${CLOUD_CONFIG.HUB_ID}`;
    }
    if ($("#cloud-publish-note")) {
      $("#cloud-publish-note").textContent =
        mode === "cloud"
          ? "Modo 5G ativo: lendo hub_state e energy_plugs direto do Supabase."
          : `PWA 5G publicado em ${CLOUD_CONFIG.CLOUD_5G_URL} (sincronize o repo remoto central-neri-app após gh auth login).`;
    }
  }

  // -------------------- Transport Bootstrapping --------------------

  function startLocalSSE() {
    transportMode = "local";
    stopCloudRealtime();
    const loginOv = $("#login-overlay");
    if (loginOv) loginOv.hidden = true;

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
    fetchCloudHubState().catch(() => {});
    clearInterval(cloudPollTimer);
    cloudPollTimer = setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      fetchCloudHubState().catch(() => {});
    }, 3000);
  }

  async function initTransport() {
    const isGithubPages = typeof location !== "undefined" && location.hostname.endsWith("github.io");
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

  // -------------------- Event Listeners (DOM only) --------------------

  if (hasDom) {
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
        if ($("#onkyo-vol-text")) $("#onkyo-vol-text").textContent = `${volSlider.value}%`;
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

    $("#toggle-pw-btn")?.addEventListener("click", () => {
      const pwInput = $("#login-password");
      const toggleBtn = $("#toggle-pw-btn");
      if (!pwInput || !toggleBtn) return;
      const showing = pwInput.type === "text";
      pwInput.type = showing ? "password" : "text";
      toggleBtn.textContent = showing ? "👁️ Mostrar" : "🙈 Ocultar";
    });

    $("#login-form")?.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const errEl = $("#login-error");
      const btn = $("#login-btn");
      const emailVal = $("#login-email").value;
      const pwVal = $("#login-password").value;
      errEl.hidden = true;
      btn.disabled = true;
      btn.textContent = "Autenticando via 5G…";
      try {
        await loginCloud5G(emailVal, pwVal);
        if (window.PasswordCredential) {
          try {
            const cred = new window.PasswordCredential({ id: emailVal, password: pwVal });
            await navigator.credentials.store(cred);
          } catch (_) {}
        }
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
      stopCloudRealtime();
      $("#login-overlay").hidden = false;
    });

    initTransport();
  }

  const exportedHelpers = {
    CLOUD_CONFIG,
    SCENE_LABELS,
    normalizePlugPower,
    computePlugPowerKw,
    mergeCloudEnergyState,
    renderPlugsMarkup,
    buildAntiCecViewModel,
    buildMatterViewModel,
    buildPs5SettingsViewModel,
  };

  if (typeof globalThis !== "undefined") {
    globalThis.__CENTRAL_NERI_HELPERS__ = exportedHelpers;
  }
  if (typeof module !== "undefined" && module.exports) {
    module.exports = exportedHelpers;
  }
})();
