type PointerSample = {
  at: number;
  x: number;
  y: number;
};

type KeySample = {
  downAt: number;
  upAt?: number;
};

type GuardOptions = {
  siteKey: string;
  action?: string;
  origin?: string;
  apiBase?: string;
  protectedAction?: boolean;
};

type StoredDeviceIdentity = {
  privateKey: CryptoKey;
  publicKey: CryptoKey;
  publicJwk: JsonWebKey;
};

const SOURCE = "oxygenguard";
const API_VERSION = "5.3";
const DB_NAME = "oxygen-guard-v5";
const STORE_NAME = "identity";
const IDENTITY_KEY = "device";

function base64url(value: ArrayBuffer | Uint8Array | string): string {
  const bytes =
    typeof value === "string"
      ? new TextEncoder().encode(value)
      : value instanceof Uint8Array
        ? value
        : new Uint8Array(value);
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

async function sha256(value: string): Promise<string> {
  return base64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
}

function openIdentityDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function idbGet<T>(db: IDBDatabase, key: string): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    const request = db.transaction(STORE_NAME, "readonly").objectStore(STORE_NAME).get(key);
    request.onsuccess = () => resolve(request.result as T | undefined);
    request.onerror = () => reject(request.error);
  });
}

function idbSet(db: IDBDatabase, key: string, value: unknown): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = db
      .transaction(STORE_NAME, "readwrite")
      .objectStore(STORE_NAME)
      .put(value, key);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
  });
}

async function deviceIdentity(): Promise<StoredDeviceIdentity | null> {
  try {
    const db = await openIdentityDb();
    const existing = await idbGet<StoredDeviceIdentity>(db, IDENTITY_KEY);
    if (existing?.privateKey && existing.publicKey && existing.publicJwk) {
      db.close();
      return existing;
    }
    const pair = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["sign", "verify"],
    );
    if (!("privateKey" in pair)) {
      db.close();
      return null;
    }
    const publicJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
    const identity = {
      privateKey: pair.privateKey,
      publicKey: pair.publicKey,
      publicJwk,
    };
    await idbSet(db, IDENTITY_KEY, identity);
    db.close();
    return identity;
  } catch {
    return null;
  }
}

function percentile(values: number[], fraction: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.round((sorted.length - 1) * fraction)));
  return sorted[index] ?? 0;
}

function average(values: number[]): number {
  return values.length === 0
    ? 0
    : values.reduce((total, value) => total + value, 0) / values.length;
}

class FeatureCollector {
  private readonly pointerSamples: PointerSample[] = [];
  private readonly pointerDowns = new Map<number, number>();
  private readonly clickDurations: number[] = [];
  private readonly keySamples = new Map<string, KeySample>();
  private readonly keyDurations: number[] = [];
  private readonly flights: number[] = [];
  private readonly keyEvents: number[] = [];
  private compositionStarts = new Map<string, number>();
  private readonly compositionDurations: number[] = [];
  private keyCount = 0;
  private backspaces = 0;
  private pastes = 0;
  private pointerEventCount = 0;
  private coalescedEventCount = 0;
  private pointerTypes = new Set<PointerEvent["pointerType"]>();
  private previousKeyUpAt: number | undefined;

  readonly stop: () => void;

  constructor() {
    const onPointerMove = (event: PointerEvent) => {
      this.pointerEventCount += 1;
      this.pointerTypes.add(event.pointerType || "mouse");
      const coalescedGetter = (
        event as PointerEvent & {
          getCoalescedEvents?: () => PointerEvent[];
        }
      ).getCoalescedEvents;
      if (typeof coalescedGetter === "function") {
        const coalesced = coalescedGetter.call(event);
        this.coalescedEventCount += coalesced.length;
        for (const sample of coalesced) {
          this.addPointer(sample.clientX, sample.clientY, sample.timeStamp);
        }
      } else {
        this.addPointer(event.clientX, event.clientY, event.timeStamp);
      }
    };
    const onPointerDown = (event: PointerEvent) => {
      this.pointerDowns.set(event.pointerId, event.timeStamp);
      this.pointerTypes.add(event.pointerType || "mouse");
    };
    const onPointerUp = (event: PointerEvent) => {
      const started = this.pointerDowns.get(event.pointerId);
      if (started !== undefined) {
        this.clickDurations.push(Math.max(0, event.timeStamp - started));
      }
      this.pointerDowns.delete(event.pointerId);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (this.isSensitiveTarget(event.target) || event.repeat) return;
      const existing = this.keySamples.get(event.code);
      if (!existing) {
        this.keySamples.set(event.code, { downAt: event.timeStamp });
        this.keyEvents.push(event.timeStamp);
        this.keyCount += 1;
        if (this.previousKeyUpAt !== undefined) {
          this.flights.push(Math.max(0, event.timeStamp - this.previousKeyUpAt));
        }
      }
      if (event.code === "Backspace") {
        this.backspaces += 1;
      }
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (this.isSensitiveTarget(event.target)) return;
      const sample = this.keySamples.get(event.code);
      if (sample) {
        sample.upAt = event.timeStamp;
        this.keyDurations.push(Math.max(0, event.timeStamp - sample.downAt));
        this.previousKeyUpAt = event.timeStamp;
      }
      this.keySamples.delete(event.code);
    };
    const onCompositionStart = (event: CompositionEvent) => {
      this.compositionStarts.set(String(event.data ?? ""), performance.now());
    };
    const onCompositionEnd = (event: CompositionEvent) => {
      const key = String(event.data ?? "");
      const started = this.compositionStarts.get(key);
      if (started !== undefined) {
        this.compositionDurations.push(Math.max(0, performance.now() - started));
      }
      this.compositionStarts.delete(key);
    };
    const onPaste = (event: ClipboardEvent) => {
      if (!this.isSensitiveTarget(event.target)) {
        this.pastes += 1;
      }
    };

    window.addEventListener("pointermove", onPointerMove, { passive: true });
    window.addEventListener("pointerdown", onPointerDown, { passive: true });
    window.addEventListener("pointerup", onPointerUp, { passive: true });
    window.addEventListener("pointercancel", onPointerUp, { passive: true });
    window.addEventListener("keydown", onKeyDown, { passive: true });
    window.addEventListener("keyup", onKeyUp, { passive: true });
    window.addEventListener("compositionstart", onCompositionStart, { passive: true });
    window.addEventListener("compositionend", onCompositionEnd, { passive: true });
    window.addEventListener("paste", onPaste, { passive: true });

    this.stop = () => {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerUp);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("compositionstart", onCompositionStart);
      window.removeEventListener("compositionend", onCompositionEnd);
      window.removeEventListener("paste", onPaste);
    };
  }

  snapshot(clear = false): Record<string, unknown> {
    const now = performance.now();
    const samples = this.pointerSamples.splice(0).filter((sample) => sample.at > 0);
    const speeds: number[] = [];
    const accelerations: number[] = [];
    const jerks: number[] = [];
    let pathLength = 0;
    let directionChanges = 0;
    let previousDirection: number | undefined;
    let previousSpeed: number | undefined;
    const pauses: number[] = [];
    for (let index = 0; index < samples.length; index += 1) {
      const current = samples[index]!;
      const previous = samples[index - 1];
      if (!previous) continue;
      const dx = current.x - previous.x;
      const dy = current.y - previous.y;
      const dt = Math.max(1, current.at - previous.at);
      const distance = Math.hypot(dx, dy);
      pathLength += distance;
      const speed = (distance / dt) * 1000;
      speeds.push(speed);
      if (previousSpeed !== undefined) {
        const acceleration = Math.abs(speed - previousSpeed) / (dt / 1000);
        accelerations.push(acceleration);
        if (accelerations.length >= 2) {
          const prior = accelerations[accelerations.length - 2] ?? 0;
          jerks.push(Math.abs(acceleration - prior) / (dt / 1000));
        }
      }
      previousSpeed = speed;
      const direction = Math.atan2(dy, dx);
      if (
        previousDirection !== undefined &&
        Math.abs(Math.atan2(Math.sin(direction - previousDirection), Math.cos(direction - previousDirection))) >
          Math.PI / 5
      ) {
        directionChanges += 1;
      }
      previousDirection = direction;
      if (distance < 0.5) {
        pauses.push(dt);
      }
    }
    const first = samples[0];
    const last = samples.at(-1);
    const net = first && last ? Math.hypot(last.x - first.x, last.y - first.y) : 0;
    const duration = first && last ? Math.max(1, last.at - first.at) : 0;
    const keyFlights = this.flights.splice(0);
    const durations = this.keyDurations.splice(0);
    const compositions = this.compositionDurations.splice(0);
    const snapshot = {
      pointer: {
        sampleCount: samples.length,
        durationMs: Math.round(duration),
        pathLengthPx: Number(pathLength.toFixed(2)),
        netDisplacementPx: Number(net.toFixed(2)),
        pathEfficiency: pathLength > 0 ? Number(Math.min(1, net / pathLength).toFixed(4)) : 0,
        speedP10: Number(percentile(speeds, 0.1).toFixed(3)),
        speedP50: Number(percentile(speeds, 0.5).toFixed(3)),
        speedP90: Number(percentile(speeds, 0.9).toFixed(3)),
        accelP50: Number(percentile(accelerations, 0.5).toFixed(3)),
        accelP90: Number(percentile(accelerations, 0.9).toFixed(3)),
        jerkP90: Number(percentile(jerks, 0.9).toFixed(3)),
        curvatureMean: Number(
          (directionChanges / Math.max(1, samples.length)).toFixed(4),
        ),
        directionChanges,
        pauseCount: pauses.length,
        pauseTotalMs: Math.round(pauses.reduce((total, value) => total + value, 0)),
        clickDownP50Ms: Number(percentile(this.clickDurations, 0.5).toFixed(2)),
        clickDownP90Ms: Number(percentile(this.clickDurations, 0.9).toFixed(2)),
        coalescedRatio:
          this.pointerEventCount > 0
            ? Number(Math.min(1, this.coalescedEventCount / this.pointerEventCount).toFixed(4))
            : 0,
        pointerTypes: [...this.pointerTypes],
      },
      keyboard: {
        keyCount: this.keyCount,
        downUpP50Ms: Number(percentile(durations, 0.5).toFixed(2)),
        downUpP90Ms: Number(percentile(durations, 0.9).toFixed(2)),
        flightP10Ms: Number(percentile(keyFlights, 0.1).toFixed(2)),
        flightP50Ms: Number(percentile(keyFlights, 0.5).toFixed(2)),
        flightP90Ms: Number(percentile(keyFlights, 0.9).toFixed(2)),
        intervalEntropy: Number(
          (
            keyFlights.length > 1
              ? Math.log2(new Set(keyFlights.map((value) => Math.round(value / 10))).size + 1)
              : 0
          ).toFixed(3),
        ),
        overlapRatio: 0,
        backspaceRate: this.keyCount > 0 ? Number((this.backspaces / this.keyCount).toFixed(4)) : 0,
        compositionCount: compositions.length,
        compositionP50Ms: Number(percentile(compositions, 0.5).toFixed(2)),
        pasteRatio: this.keyCount > 0 ? Number((this.pastes / this.keyCount).toFixed(4)) : 0,
        sampleConfidence: Math.min(1, (samples.length + this.keyCount) / 80),
      },
      visible: document.visibilityState === "visible",
      focused: document.hasFocus(),
      sampleConfidence: Math.min(1, (samples.length + this.keyCount) / 80),
      windowStart: new Date(Date.now() - Math.max(1000, duration)).toISOString(),
      windowEnd: new Date().toISOString(),
    };
    if (clear) {
      this.keyCount = 0;
      this.backspaces = 0;
      this.pastes = 0;
      this.pointerEventCount = 0;
      this.coalescedEventCount = 0;
      this.pointerTypes.clear();
      this.clickDurations.length = 0;
      this.keyEvents.length = 0;
    }
    return snapshot;
  }

  private addPointer(x: number, y: number, at: number): void {
    this.pointerSamples.push({
      x: Math.round(x * 2) / 2,
      y: Math.round(y * 2) / 2,
      at,
    });
    if (this.pointerSamples.length > 4000) {
      this.pointerSamples.splice(0, 1000);
    }
  }

  private isSensitiveTarget(target: EventTarget | null): boolean {
    return (
      target instanceof Element &&
      Boolean(
        target.closest(
          "input[type='password'], input[type='email'], input[autocomplete='one-time-code'], textarea, [contenteditable='true']",
        ),
      )
    );
  }
}

class OxygenGuardClient {
  private sessionId: string | null = null;
  private options: Required<Omit<GuardOptions, "origin">> & { origin: string } | null = null;
  private collector: FeatureCollector | null = null;
  private telemetryTimer: number | null = null;
  private sequence = 0;
  private flushing: Promise<void> | null = null;
  private identityCache: StoredDeviceIdentity | null = null;

  async start(input: GuardOptions) {
    const apiBase = (input.apiBase ?? location.origin).replace(/\/$/, "");
    const options = {
      siteKey: input.siteKey,
      action: input.action ?? "submit",
      origin: input.origin ?? location.origin,
      apiBase,
      protectedAction: input.protectedAction ?? false,
    };
    this.options = options;
    this.collector?.stop();
    this.collector = new FeatureCollector();
    const fingerprint = await this.fingerprint(options);
    const response = await fetch(`${apiBase}/v5/sessions`, {
      method: "POST",
      credentials: "same-origin",
      headers: {
        "Content-Type": "application/json",
        "X-Oxygen-Challenge-API-Version": API_VERSION,
      },
      body: JSON.stringify({
        siteKey: options.siteKey,
        action: options.action,
        origin: options.origin,
        fingerprint,
        clientContext: this.clientContext(),
      }),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(body.error ?? `SESSION_CREATE_FAILED_${response.status}`);
    }
    this.sessionId = String(body.sessionId);
    this.sequence = 0;
    this.scheduleTelemetry();
    window.dispatchEvent(
      new CustomEvent("oxygenguard:ready", {
        detail: { sessionId: this.sessionId, ...body },
      }),
    );
    return body;
  }

  async assess(input: { protectedAction?: boolean; path?: string; method?: string } = {}) {
    if (!this.sessionId || !this.options) {
      throw new Error("OxygenGuard is not started");
    }
    await this.flush();
    const response = await fetch(`${this.options.apiBase}/v5/assess`, {
      method: "POST",
      credentials: "same-origin",
      headers: {
        "Content-Type": "application/json",
        "X-Oxygen-Challenge-API-Version": API_VERSION,
      },
      body: JSON.stringify({
        sessionId: this.sessionId,
        siteKey: this.options.siteKey,
        action: this.options.action,
        requestContext: {
          path: input.path ?? location.pathname,
          method: input.method ?? "GET",
          navigation: true,
          protectedAction: input.protectedAction ?? this.options.protectedAction,
        },
      }),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(body.error ?? `ASSESS_FAILED_${response.status}`);
    }
    window.dispatchEvent(new CustomEvent("oxygenguard:assessed", { detail: body }));
    return body;
  }

  stop() {
    if (this.telemetryTimer !== null) {
      window.clearInterval(this.telemetryTimer);
      this.telemetryTimer = null;
    }
    this.collector?.stop();
    this.collector = null;
    this.sessionId = null;
    this.options = null;
  }

  getSessionId(): string | null {
    return this.sessionId;
  }

  private scheduleTelemetry() {
    if (this.telemetryTimer !== null) {
      window.clearInterval(this.telemetryTimer);
    }
    this.telemetryTimer = window.setInterval(() => void this.flush(), 10_000);
  }

  private async flush(): Promise<void> {
    if (this.flushing) {
      return this.flushing;
    }
    if (!this.sessionId || !this.options || !this.collector) {
      return;
    }
    const windowData = this.collector.snapshot(true);
    this.flushing = fetch(`${this.options.apiBase}/v5/telemetry`, {
      method: "POST",
      credentials: "same-origin",
      headers: {
        "Content-Type": "application/json",
        "X-Oxygen-Challenge-API-Version": API_VERSION,
      },
      body: JSON.stringify({
        sessionId: this.sessionId,
        sequence: this.sequence,
        window: windowData,
      }),
    })
      .then((response) => {
        if (response.ok) {
          this.sequence += 1;
        }
      })
      .catch(() => undefined)
      .finally(() => {
        this.flushing = null;
      });
    return this.flushing;
  }

  private async fingerprint(options: {
    siteKey: string;
    action: string;
    origin: string;
  }) {
    const identity = await this.deviceIdentity();
    const attributes = {
      platform: navigator.platform,
      languages: navigator.languages,
      screen: [screen.width, screen.height, screen.colorDepth, devicePixelRatio],
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      hardwareConcurrency: navigator.hardwareConcurrency,
    };
    const keyMaterial = identity ? JSON.stringify(identity.publicJwk) : "no-key";
    const compositeId = `fp_${await sha256(JSON.stringify(attributes) + keyMaterial)}`;
    let keyProof: string | undefined;
    if (identity) {
      const issuedAt = new Date().toISOString();
      const payload = `${options.siteKey}|${options.action}|${options.origin}|${issuedAt}`;
      try {
        const signature = await crypto.subtle.sign(
          { name: "ECDSA", hash: "SHA-256" },
          identity.privateKey,
          new TextEncoder().encode(payload),
        );
        keyProof = JSON.stringify({
          publicKeyJwk: identity.publicJwk,
          issuedAt,
          payload,
          signature: base64url(signature),
        });
      } catch {
        keyProof = undefined;
      }
    }
    return {
      compositeId,
      confidence: identity && keyProof ? 0.88 : 0.42,
      ...(keyProof ? { keyProof } : {}),
      components: {
        platform: await sha256(String(attributes.platform ?? "")),
        screen: await sha256(JSON.stringify(attributes.screen)),
        timezone: await sha256(String(attributes.timezone ?? "")),
      },
    };
  }

  private async deviceIdentity(): Promise<StoredDeviceIdentity | null> {
    if (this.identityCache) {
      return this.identityCache;
    }
    this.identityCache = await deviceIdentity();
    return this.identityCache;
  }

  private clientContext() {
    return {
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "Etc/Unknown",
      timezoneOffsetMinutes: new Date().getTimezoneOffset(),
      systemLanguage: navigator.language || "und",
      languages: Array.from(navigator.languages ?? []).slice(0, 12),
      selectedLanguage: document.documentElement.lang || undefined,
      platform: navigator.platform || undefined,
      hardwareConcurrency: navigator.hardwareConcurrency || undefined,
      deviceMemory: (navigator as Navigator & { deviceMemory?: number }).deviceMemory,
      touchPoints: navigator.maxTouchPoints,
      colorScheme: matchMedia("(prefers-color-scheme: dark)").matches
        ? "dark"
        : matchMedia("(prefers-color-scheme: light)").matches
          ? "light"
          : "no-preference",
      reducedMotion: matchMedia("(prefers-reduced-motion: reduce)").matches,
      webdriver: (navigator as Navigator & { webdriver?: boolean }).webdriver === true,
      cookiesEnabled: navigator.cookieEnabled,
      screen: {
        width: screen.width,
        height: screen.height,
        pixelRatio: devicePixelRatio || 1,
        colorDepth: screen.colorDepth,
      },
    };
  }
}

declare global {
  interface Window {
    OxygenGuard: OxygenGuardClient;
  }
}

const client = new OxygenGuardClient();
window.OxygenGuard = client;

const currentScript = document.currentScript as HTMLScriptElement | null;
if (currentScript?.dataset.auto === "1" && currentScript.dataset.sitekey) {
  void client.start({
    siteKey: currentScript.dataset.sitekey,
    action: currentScript.dataset.action ?? "submit",
    apiBase: currentScript.src ? new URL(currentScript.src).origin : location.origin,
    protectedAction: true,
  });
}

void SOURCE;
