import React, { useState, useEffect, useRef, useMemo } from "react";
import {
  ShieldCheck,
  Search,
  Plus,
  Check,
  Trash2,
  QrCode,
  Camera,
  Upload,
  X,
  ScanLine,
  Minus,
  Settings as SettingsIcon,
  HelpCircle,
  AlertTriangle,
  FileDown,
  FileUp,
  Sun,
  Moon,
  Laptop,
  Info,
  ArrowLeft,
  Heart,
  Globe,
  ExternalLink,
  Power,
  RefreshCw,
  Download,
  Sparkles,
} from "lucide-react";
import {
  OtpAccount,
  CodeInfo,
  computeTotp,
  isValidSecret,
  mergeAccounts,
  parseGoogleMigrationUri,
  parseOtpauthUri,
  toAccount,
} from "./utils/totpClient";
import { scanQrFromFile, scanQrFromVideo, scanQrFromDataUrl } from "./utils/qrScanner";

// Safe invoke wrapper for Tauri
const APP_VERSION = __APP_VERSION__;

function formatCode(raw: string): string {
  if (raw.length === 6) return `${raw.slice(0, 3)} ${raw.slice(3)}`;
  if (raw.length === 8) return `${raw.slice(0, 4)} ${raw.slice(4)}`;
  return raw;
}

async function tauriInvoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (typeof window !== "undefined" && (window as any).__TAURI_INTERNALS__) {
    const { invoke } = await import("@tauri-apps/api/core");
    return await invoke<T>(cmd, args);
  }
  throw new Error("Tauri runtime not detected");
}

async function openExternalUrl(url: string) {
  try {
    const { openUrl } = await import("@tauri-apps/plugin-opener");
    await openUrl(url);
  } catch {
    window.open(url, "_blank");
  }
}

/** Opens the system file picker. Resolves null when cancelled. */
function pickFile(accept: string): Promise<File | null> {
  // The picker takes focus from the popup, which would otherwise close it
  tauriInvoke("set_prevent_close_on_blur", { prevent: true }).catch(() => {});
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = accept;
    const done = () => {
      tauriInvoke("set_prevent_close_on_blur", { prevent: false }).catch(() => {});
      tauriInvoke("show_main_window").catch(() => {}); // give the popup its focus back
      resolve(input.files?.[0] ?? null);
    };
    input.onchange = done;
    input.oncancel = done;
    input.click();
  });
}

interface ConfirmRequest {
  title: string;
  body: string;
  action: string;
  onConfirm: () => void;
}

// window.confirm() does nothing in the macOS webview (it always answers "Cancel")
function ConfirmDialog({ request, onClose }: { request: ConfirmRequest; onClose: () => void }) {
  return (
    <div className="wm-modal-overlay" style={{ zIndex: 110 }}>
      <div className="wm-modal" role="alertdialog" aria-modal="true" aria-labelledby="confirm-title" aria-describedby="confirm-body">
        <div className="wm-modal-header">
          <div className="wm-modal-title" id="confirm-title">
            <AlertTriangle size={14} />
            <span>{request.title}</span>
          </div>
        </div>
        <div className="wm-modal-body">
          <p id="confirm-body" style={{ fontSize: 12, color: "var(--muted-foreground)", lineHeight: 1.45, margin: 0 }}>
            {request.body}
          </p>
          <div style={{ display: "flex", gap: 8 }}>
            <button id="confirm-cancel-btn" className="wm-btn-secondary" style={{ flex: 1 }} autoFocus onClick={onClose}>
              Cancel
            </button>
            <button
              id="confirm-accept-btn"
              className="wm-danger-btn"
              style={{ flex: 1 }}
              onClick={() => {
                onClose();
                request.onConfirm();
              }}
            >
              {request.action}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

interface AppSettings {
  openAtLogin: boolean;
  privacyMode: boolean;
  clipboardTimeoutSec: number;
  theme: "dark" | "light" | "system";
}

const DEFAULT_SETTINGS: AppSettings = {
  openAtLogin: false,
  privacyMode: false,
  clipboardTimeoutSec: 30,
  theme: "system",
};

export function App() {
  // Accounts vault (kept strictly in memory when app is running - zero plaintext in web storage)
  const [accounts, setAccounts] = useState<OtpAccount[]>([]);
  // Saving is only allowed once the vault has loaded; otherwise an unread vault would be overwritten with [].
  const [vaultReady, setVaultReady] = useState(false);
  const [vaultError, setVaultError] = useState<string | null>(null);
  // Latest values for the long-lived paste/drop/camera listeners
  const accountsRef = useRef(accounts);
  accountsRef.current = accounts;
  const vaultReadyRef = useRef(vaultReady);
  vaultReadyRef.current = vaultReady;
  // One save at a time, in order, so an older list can never land on top of a newer one
  const saveQueueRef = useRef<Promise<unknown>>(Promise.resolve());
  // Copies are recorded here and applied when the popup hides, so the list doesn't reorder under the cursor.
  const pendingUseRef = useRef(new Map<string, number>());

  // Settings
  const [settings, setSettings] = useState<AppSettings>(() => {
    const saved = localStorage.getItem("authg_settings") || localStorage.getItem("authdesk_settings");
    if (saved) {
      try {
        const parsed = JSON.parse(saved);
        return { ...DEFAULT_SETTINGS, ...parsed };
      } catch {
        return DEFAULT_SETTINGS;
      }
    }
    return DEFAULT_SETTINGS;
  });

  const [codes, setCodes] = useState<Record<string, CodeInfo>>({});
  const [searchQuery, setSearchQuery] = useState("");
  const [focusedIndex, setFocusedIndex] = useState<number>(-1);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [toast, setToast] = useState<{ message: string; error: boolean } | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [confirmRequest, setConfirmRequest] = useState<ConfirmRequest | null>(null);

  // Views & Modals
  const [currentView, setCurrentView] = useState<"vault" | "settings" | "help">("vault");
  const [isImportModalOpen, setIsImportModalOpen] = useState(false);
  const [selectedAccount, setSelectedAccount] = useState<OtpAccount | null>(null);



  // Modal active tabs
  const [activeImportTab, setActiveImportTab] = useState<"qr" | "manual">("qr");
  const [activeHelpTab, setActiveHelpTab] = useState<"google" | "shortcuts" | "faq">("google");

  // Manual Add Form
  const [manualIssuer, setManualIssuer] = useState("");
  const [manualName, setManualName] = useState("");
  const [manualSecret, setManualSecret] = useState("");
  const [manualDigits, setManualDigits] = useState(6);
  const [manualAlgo, setManualAlgo] = useState<"SHA1" | "SHA256" | "SHA512">("SHA1");

  // Migration URI input

  // Camera Scanning
  const [isCameraActive, setIsCameraActive] = useState(false);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const [isDraggingFile, setIsDraggingFile] = useState(false);

  // Global 30s Countdown
  const [secondsRemaining, setSecondsRemaining] = useState(30);

  // In-App Update State
  const [updateStatus, setUpdateStatus] = useState<{
    state: "idle" | "checking" | "up-to-date" | "available" | "installing" | "error";
    version?: string;
    body?: string;
    date?: string;
    error?: string;
  }>({ state: "idle" });

  const isMac = typeof navigator !== "undefined" && /Macintosh|Mac OS X/i.test(navigator.userAgent);
  const modKey = isMac ? "⌘" : "Ctrl";

  // Apply Platform, Theme & Accent Color to root document
  useEffect(() => {
    const root = document.documentElement;
    if (!isMac) {
      root.classList.add("not-mac");
    } else {
      root.classList.remove("not-mac");
    }

    const media = window.matchMedia("(prefers-color-scheme: dark)");

    const applyTheme = () => {
      const isDark =
        settings.theme === "dark" ||
        (settings.theme === "system" && media.matches);

      if (isDark) {
        root.classList.remove("theme-light");
        root.classList.add("theme-dark");
      } else {
        root.classList.remove("theme-dark");
        root.classList.add("theme-light");
      }
    };

    applyTheme();
    if ((window as any).__TAURI_INTERNALS__) {
      import("@tauri-apps/api/window").then(({ getCurrentWindow }) =>
        getCurrentWindow()
          .setTheme(settings.theme === "system" ? null : settings.theme)
          .catch(() => {})
      );
    }
    media.addEventListener("change", applyTheme);
    return () => media.removeEventListener("change", applyTheme);
  }, [settings.theme, isMac]);

  // Sync with native disk vault on boot and safely migrate/purge any legacy plaintext storage
  useEffect(() => {
    async function initVault() {
      const legacyAccountsStr = localStorage.getItem("authg_accounts") || localStorage.getItem("authdesk_accounts");

      let diskExists = false;
      try {
        diskExists = await tauriInvoke<boolean>("check_vault_exists");
      } catch {}

      if (diskExists) {
        try {
          setAccounts(await tauriInvoke<OtpAccount[]>("load_accounts_vault"));
        } catch (e) {
          // Never overwrite a vault we couldn't read (e.g. Keychain access denied): stay read-only and say why.
          setVaultError(String(e));
          return;
        }
      } else if (legacyAccountsStr) {
        // Migrating from legacy plaintext storage: only purge it once it's safely in the vault
        try {
          const parsed = JSON.parse(legacyAccountsStr);
          if (Array.isArray(parsed) && parsed.length > 0) {
            await tauriInvoke("save_accounts_vault", { accounts: parsed });
            setAccounts(parsed);
          }
        } catch (e) {
          setVaultError(String(e));
          return;
        }
      }

      // Security: Purge unencrypted accounts and old pin keys from localStorage permanently
      localStorage.removeItem("authg_accounts");
      localStorage.removeItem("authdesk_accounts");
      localStorage.removeItem("authg_pin");
      setVaultReady(true);
    }

    initVault();
  }, []);

  // Save settings
  useEffect(() => {
    localStorage.setItem("authg_settings", JSON.stringify(settings));
    tauriInvoke("set_open_at_login", { enable: settings.openAtLogin }).catch(() => {});
  }, [settings]);

  // Persist accounts to encrypted vault on change (zero web storage, instant AES-256 persistence)
  useEffect(() => {
    if (!vaultReady) return;
    saveQueueRef.current = saveQueueRef.current
      .then(() => tauriInvoke("save_accounts_vault", { accounts }))
      .catch((e) => showError(`Could not save vault: ${e}`));
  }, [accounts, vaultReady]);

  // Global hotkey / paste listener (⌘V) to automatically import QR images
  useEffect(() => {
    async function handleGlobalPaste(e: ClipboardEvent) {
      if (!e.clipboardData) return;
      const image = Array.from(e.clipboardData.items)
        .find((item) => item.type.startsWith("image/"))
        ?.getAsFile();
      if (image) {
        e.preventDefault();
        await importImage(image);
        return;
      }

      const text = e.clipboardData.getData("text").trim();
      if (/^otpauth(-migration)?:\/\//i.test(text)) {
        e.preventDefault(); // it's an import, not text for the search box
        handleScannedData(text);
      }
    }

    window.addEventListener("paste", handleGlobalPaste);
    return () => window.removeEventListener("paste", handleGlobalPaste);
  }, []);

  // Prevent default browser navigation when dropping files into window
  useEffect(() => {
    const preventDrag = (e: DragEvent) => {
      e.preventDefault();
    };
    window.addEventListener("dragover", preventDrag);
    window.addEventListener("drop", preventDrag);
    return () => {
      window.removeEventListener("dragover", preventDrag);
      window.removeEventListener("drop", preventDrag);
    };
  }, []);

  // Listen to native Tauri file drop events (e.g. dropped from macOS Finder)
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    const setupTauriDrop = async () => {
      if (typeof window !== "undefined" && (window as any).__TAURI_INTERNALS__) {
        try {
          const { getCurrentWebviewWindow } = await import("@tauri-apps/api/webviewWindow");
          const appWindow = getCurrentWebviewWindow();
          unlisten = await appWindow.onDragDropEvent(async (event) => {
            if (event.payload.type === "enter" || (event.payload as any).type === "over") {
              setIsDraggingFile(true);
            } else if (event.payload.type === "leave") {
              setIsDraggingFile(false);
            } else if (event.payload.type === "drop") {
              setIsDraggingFile(false);
              const paths = (event.payload as any).paths;
              if (paths && paths.length > 0) {
                const filePath = paths[0];
                try {
                  const dataUrl = await tauriInvoke<string>("read_image_base64", { path: filePath });
                  handleScannedData(await scanQrFromDataUrl(dataUrl));
                } catch (e) {
                  showError(typeof e === "string" ? e : "Couldn't read that image");
                }
              }
            }
          });
        } catch {
          // Ignore if Tauri drag-drop is unsupported in this environment
        }
      }
    };
    setupTauriDrop();
    return () => {
      if (unlisten) unlisten();
    };
  }, []);

  // Popup was dismissed (click outside, tray click, Esc): stop the camera, apply recent-use ordering
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    if ((window as any).__TAURI_INTERNALS__) {
      import("@tauri-apps/api/event").then(({ listen }) =>
        listen("popup-hidden", () => {
          stopCamera();
          const used = pendingUseRef.current;
          if (used.size === 0) return;
          pendingUseRef.current = new Map();
          setAccounts((prev) => prev.map((a) => (used.has(a.id) ? { ...a, lastUsed: used.get(a.id) } : a)));
        }).then((fn) => (unlisten = fn))
      );
    }
    return () => unlisten?.();
  }, []);

  // Every time the popup opens, typing goes straight to search
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    if ((window as any).__TAURI_INTERNALS__) {
      import("@tauri-apps/api/event").then(({ listen }) =>
        listen("popup-shown", () => {
          if (!document.querySelector(".wm-modal")) document.getElementById("search-accounts-input")?.focus();
        }).then((fn) => (unlisten = fn))
      );
    }
    return () => unlisten?.();
  }, []);

  // Global key navigation (Escape to go back/close, ⌘K to search)
  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") {
        if (confirmRequest) {
          setConfirmRequest(null);
        } else if (isImportModalOpen) {
          stopCamera();
          setIsImportModalOpen(false);
        } else if (selectedAccount) {
          setSelectedAccount(null);
        } else if (currentView !== "vault") {
          setCurrentView("vault");
        } else if (searchQuery) {
          setSearchQuery("");
        } else {
          tauriInvoke("hide_main_window").catch(() => {});
        }
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        if (currentView !== "vault") {
          setCurrentView("vault");
        }
        setTimeout(() => {
          document.getElementById("search-accounts-input")?.focus();
        }, 50);
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "q") {
        e.preventDefault();
        tauriInvoke("quit_app").catch(() => {});
      }
    }

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [confirmRequest, isImportModalOpen, selectedAccount, currentView, searchQuery]);


  // Periodic TOTP calculation
  useEffect(() => {
    let active = true;

    async function tick() {
      const nowSec = Math.floor(Date.now() / 1000);
      const remaining = 30 - (nowSec % 30);
      if (active) setSecondsRemaining(remaining);

      const computed: Record<string, CodeInfo> = {};
      for (const acc of accounts) {
        try {
          // HOTP is counter-based; a time-based code for it would look valid but never work
          if (acc.otpType === "HOTP") throw new Error("HOTP unsupported");
          const res = await computeTotp(acc.secret, acc.algorithm, acc.digits, acc.period, nowSec);
          if (res.secondsRemaining <= 5) {
            res.nextCode = (await computeTotp(acc.secret, acc.algorithm, acc.digits, acc.period, nowSec + acc.period)).code;
          }
          computed[acc.id] = res;
        } catch {
          computed[acc.id] = {
            code: "------",
            secondsRemaining: 0,
            period: 30,
            progressPercent: 0,
          };
        }
      }
      if (active) {
        setCodes(computed);
      }
    }

    tick();
    const interval = setInterval(tick, 1000);
    return () => {
      active = false;
      clearInterval(interval);
    };
  }, [accounts]);

  // Camera QR scanner logic
  useEffect(() => {
    if (!isCameraActive) return;
    let animId: number;
    let scanTimer: ReturnType<typeof setTimeout>;
    let isActive = true;

    tauriInvoke("set_prevent_close_on_blur", { prevent: true }).catch(() => {});

    const startCamera = async () => {
      try {
        // Check native macOS permission status first
        try {
          const permStatus = await tauriInvoke<string>("check_camera_permission");
          if (permStatus === "denied") {
            showError("Camera permission denied. Enable Camera in macOS System Settings > Privacy & Security.");
            setIsCameraActive(false);
            return;
          }
        } catch {}

        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
          showError("Camera API not supported in this environment");
          setIsCameraActive(false);
          return;
        }

        let stream: MediaStream;
        try {
          stream = await navigator.mediaDevices.getUserMedia({
            video: {
              width: { ideal: 1280 },
              height: { ideal: 720 },
            },
          });
        } catch {
          stream = await navigator.mediaDevices.getUserMedia({ video: true });
        }

        if (!isActive) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }

        streamRef.current = stream;
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          videoRef.current.setAttribute("playsinline", "true");
          await videoRef.current.play().catch(() => {});
        }
        // The first-use permission prompt takes focus; take it back so Esc and click-away work
        tauriInvoke("show_main_window").catch(() => {});

        const checkFrame = () => {
          if (!isActive) return;
          if (videoRef.current && videoRef.current.videoWidth > 0) {
            const scanned = scanQrFromVideo(videoRef.current);
            if (scanned) {
              handleScannedData(scanned);
              stopCamera();
              return;
            }
          }
          scanTimer = setTimeout(() => (animId = requestAnimationFrame(checkFrame)), 150);
        };

        animId = requestAnimationFrame(checkFrame);
      } catch (err: any) {
        console.error("Camera access error:", err);
        if (err?.name === "NotAllowedError" || err?.name === "PermissionDeniedError") {
          showError("Camera access denied. Enable Camera in macOS System Settings > Privacy & Security > Camera.");
        } else if (err?.name === "NotFoundError" || err?.name === "DevicesNotFoundError") {
          showError("No camera detected on this machine.");
        } else {
          showError(`Camera error: ${err?.message || err?.name || "Unavailable"}`);
        }
        setIsCameraActive(false);
      }
    };

    startCamera();

    return () => {
      isActive = false;
      cancelAnimationFrame(animId);
      clearTimeout(scanTimer);
      releaseCamera();
    };
  }, [isCameraActive]);

  function releaseCamera() {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
    tauriInvoke("set_prevent_close_on_blur", { prevent: false }).catch(() => {});
  }

  function stopCamera() {
    setIsCameraActive(false); // effect cleanup releases the stream
  }

  function showToast(message: string, error = false) {
    clearTimeout(toastTimerRef.current); // otherwise the previous toast's timer hides this one early
    setToast({ message, error });
    toastTimerRef.current = setTimeout(() => setToast(null), error ? 4000 : 2500);
  }

  function showError(message: string) {
    showToast(message, true);
  }

  async function copyCode(code: string, id: string) {
    const raw = code.replace(/\s+/g, "");
    if (raw === "------") return;

    try {
      const clearTime = settings.clipboardTimeoutSec;
      try {
        // Native concealed pasteboard marker (hides from Raycast, Alfred, Maccy, Windows History)
        await tauriInvoke("copy_concealed_totp", { code: raw, timeoutSecs: clearTime });
      } catch {
        await navigator.clipboard.writeText(raw);
        if (clearTime > 0) {
          setTimeout(async () => {
            try {
              const current = await navigator.clipboard.readText();
              if (current === raw) {
                await navigator.clipboard.writeText("");
              }
            } catch {}
          }, clearTime * 1000);
        }
      }

      setCopiedId(id);
      pendingUseRef.current.set(id, Date.now());
      showToast(clearTime > 0 ? `Copied ${raw} (clears in ${clearTime}s)` : `Copied ${raw}`);
      setTimeout(() => setCopiedId((current) => (current === id ? null : current)), 1500);
    } catch {
      showError("Failed to copy code");
    }
  }

  /** The only way accounts get in. Refuses while the vault can't be saved, and reports what happened. */
  function addAccounts(incoming: OtpAccount[], invalid = 0): boolean {
    if (!vaultReadyRef.current) {
      showError("Your vault isn't open, so nothing was added. Restart AuthG and try again.");
      return false;
    }
    const { accounts: merged, added, skipped } = mergeAccounts(accountsRef.current, incoming);
    accountsRef.current = merged;
    if (added > 0) setAccounts(merged);

    const parts = [added === 1 && incoming.length === 1 ? `Added ${incoming[0].issuer}` : `Added ${added}`];
    if (skipped > 0) parts.push(`skipped ${skipped} already here`);
    if (invalid > 0) parts.push(`${invalid} invalid`);
    showToast(parts.join(", "), added === 0 && invalid > 0);
    return true;
  }

  /** Handles a decoded QR code or pasted link. Every import path ends here, so there is one message per import. */
  function handleScannedData(data: string | null) {
    if (!data) {
      showError("No QR code found in that image");
      return;
    }
    try {
      const imported = /^otpauth-migration:/i.test(data) ? parseGoogleMigrationUri(data) : [parseOtpauthUri(data)];
      if (imported.length === 0) throw new Error("No accounts found in that QR code");
      if (addAccounts(imported)) setIsImportModalOpen(false);
    } catch (e: any) {
      showError(e?.message || "Failed to parse QR");
    }
  }

  async function importImage(file: File) {
    try {
      handleScannedData(await scanQrFromFile(file));
    } catch {
      showError("Couldn't read that image");
    }
  }

  async function handleDrop(e: React.DragEvent<HTMLElement>) {
    e.preventDefault();
    e.stopPropagation();
    setIsDraggingFile(false);
    const file = e.dataTransfer.files?.[0];
    if (file) await importImage(file);
  }

  function handleAddManual() {
    if (!manualSecret.trim() || !manualIssuer.trim()) {
      showError("Issuer and secret key are required");
      return;
    }
    if (!isValidSecret(manualSecret)) {
      showError("Invalid secret key. It should only have letters A-Z and digits 2-7.");
      return;
    }

    const account = toAccount({
      issuer: manualIssuer,
      name: manualName,
      secret: manualSecret,
      algorithm: manualAlgo,
      digits: manualDigits,
    });
    if (!addAccounts([account])) return;
    setManualIssuer("");
    setManualName("");
    setManualSecret("");
    setIsImportModalOpen(false);
  }

  function handleDeleteAccount(id: string) {
    setAccounts((prev) => prev.filter((a) => a.id !== id));
    showToast("Account deleted");
    setSelectedAccount(null);
  }


  function handleExportBackup() {
    if (accounts.length === 0) {
      showError("No accounts to export");
      return;
    }
    setConfirmRequest({
      title: "Export unencrypted backup?",
      body: "This saves your 2FA secret keys to a plain JSON file in Downloads. Anyone who can open that file can generate your codes.",
      action: "Export",
      onConfirm: async () => {
        const now = new Date().toISOString();
        const json = JSON.stringify({
          version: "2.0",
          app: "AuthG",
          securityNotice: "CONFIDENTIAL: Contains unencrypted two-factor authentication secret keys.",
          exportedAt: now,
          accounts: accountsRef.current,
        }, null, 2);
        try {
          const name = await tauriInvoke<string>("export_backup", { json, date: now.split("T")[0] });
          showToast(`Saved to Downloads: ${name}`);
        } catch (e) {
          showError(`Export failed: ${e}`);
        }
      },
    });
  }

  async function handleRestoreBackup() {
    const file = await pickFile(".json,.authg,.authdesk");
    if (!file) return;
    let entries: unknown;
    try {
      const parsed = JSON.parse(await file.text());
      entries = Array.isArray(parsed) ? parsed : parsed?.accounts;
    } catch {
      showError("Invalid backup JSON file");
      return;
    }
    if (!Array.isArray(entries) || entries.length === 0) {
      showError("No accounts found in backup file");
      return;
    }
    const valid: OtpAccount[] = [];
    for (const entry of entries) {
      try {
        valid.push(toAccount(entry));
      } catch {
        // counted as invalid below
      }
    }
    if (addAccounts(valid, entries.length - valid.length) && valid.length > 0) setCurrentView("vault");
  }

  function handleWipeVault() {
    setConfirmRequest({
      title: "Wipe all accounts?",
      body: "This deletes every account from this device and can't be undone. Make sure you have a backup or another way to sign in.",
      action: "Wipe everything",
      onConfirm: async () => {
        try {
          await saveQueueRef.current; // let a running save finish first, or it would bring the vault back
          await tauriInvoke("wipe_vault");
        } catch (e) {
          showError(`Could not wipe the vault: ${e}`);
          return;
        }
        pendingUseRef.current.clear();
        accountsRef.current = [];
        setAccounts([]);
        setCodes({});
        setVaultError(null);
        setVaultReady(true);
        localStorage.removeItem("authg_accounts");
        localStorage.removeItem("authdesk_accounts");
        localStorage.removeItem("authg_pin");
        showToast("Vault wiped clean");
        setCurrentView("vault");
      },
    });
  }

  async function handleCheckUpdate() {
    setUpdateStatus({ state: "checking" });
    try {
      const result = await tauriInvoke<{
        should_update: boolean;
        current_version: string;
        version?: string;
        body?: string;
        date?: string;
      }>("check_app_update");

      if (result.should_update && result.version) {
        setUpdateStatus({
          state: "available",
          version: result.version,
          body: result.body,
          date: result.date,
        });
        showToast(`Update v${result.version} available!`);
      } else {
        setUpdateStatus({ state: "up-to-date" });
        showToast(`AuthG is up to date (v${result.current_version})`);
      }
    } catch (err: any) {
      const errMsg = typeof err === "string" ? err : err?.message || "Failed to check for updates";
      setUpdateStatus({ state: "error", error: errMsg });
      showError("Update check failed");
    }
  }

  async function handleInstallUpdate() {
    setUpdateStatus((prev) => ({ ...prev, state: "installing" }));
    showToast("Downloading and applying update...");
    try {
      await tauriInvoke("install_app_update");
    } catch (err: any) {
      const errMsg = typeof err === "string" ? err : err?.message || "Installation failed";
      setUpdateStatus({ state: "error", error: errMsg });
      showError(errMsg);
    }
  }

  const filtered = useMemo(() => {
    const q = searchQuery.toLowerCase().trim();
    const matches = q
      ? accounts.filter((a) => a.issuer.toLowerCase().includes(q) || a.name.toLowerCase().includes(q))
      : accounts;
    return [...matches].sort((a, b) => (b.lastUsed ?? 0) - (a.lastUsed ?? 0));
  }, [accounts, searchQuery]);

  // Searching selects the top match, so type-then-Enter copies it
  useEffect(() => {
    setFocusedIndex(searchQuery.trim() ? 0 : -1);
  }, [searchQuery]);

  // Arrow key navigation (↑ / ↓) across accounts and Enter on focused card to copy
  useEffect(() => {
    function handleListNavKeys(e: KeyboardEvent) {
      if (currentView !== "vault" || confirmRequest || isImportModalOpen || selectedAccount || filtered.length === 0) {
        return;
      }

      if (e.key === "ArrowDown") {
        e.preventDefault();
        setFocusedIndex((prev) => {
          const next = prev < filtered.length - 1 ? prev + 1 : 0;
          const el = document.getElementById(`account-card-${filtered[next].id}`);
          el?.scrollIntoView({ block: "nearest", behavior: "smooth" });
          return next;
        });
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setFocusedIndex((prev) => {
          const next = prev > 0 ? prev - 1 : filtered.length - 1;
          const el = document.getElementById(`account-card-${filtered[next].id}`);
          el?.scrollIntoView({ block: "nearest", behavior: "smooth" });
          return next;
        });
      } else if (e.key === "Enter") {
        if (focusedIndex >= 0 && focusedIndex < filtered.length) {
          e.preventDefault();
          const target = filtered[focusedIndex];
          const info = codes[target.id];
          const raw = info?.code || "";
          if (raw) copyCode(raw, target.id);
        }
      }
    }

    window.addEventListener("keydown", handleListNavKeys);
    return () => window.removeEventListener("keydown", handleListNavKeys);
  }, [currentView, confirmRequest, isImportModalOpen, selectedAccount, filtered, focusedIndex, codes]);

  const tickerClass =
    secondsRemaining <= 5
      ? "urgent"
      : secondsRemaining <= 10
      ? "warning"
      : "safe";

  return (
    <div className="wm-window" id="authg-window">
      {currentView === "settings" ? (
        <>
          {/* Settings Full Page Header */}
          <header className="wm-page-header" data-tauri-drag-region>
            <button
              id="settings-back-btn"
              className="wm-back-btn"
              onClick={() => setCurrentView("vault")}
            >
              <ArrowLeft size={14} />
              <span>Back</span>
            </button>
            <span className="wm-page-title">Settings</span>
            <div style={{ width: 52 }} />
          </header>

          {/* Settings Page Content */}
          <main className="wm-page-content" id="settings-page">
            {/* Section 1: Appearance & Theme */}
            <section>
              <div className="wm-section-title">Appearance</div>
              <div className="wm-section-card">
                <div className="wm-field">
                  <label className="wm-label">Theme Mode</label>
                  <div style={{ display: "flex", gap: 6, marginTop: 4 }}>
                    <button
                      id="theme-dark-btn"
                      className="wm-btn-secondary"
                      style={{
                        flex: 1,
                        borderColor: settings.theme === "dark" ? "var(--primary)" : undefined,
                        background: settings.theme === "dark" ? "var(--card-hover)" : undefined,
                      }}
                      onClick={() => setSettings((s) => ({ ...s, theme: "dark" }))}
                    >
                      <Moon size={12} /> Dark
                    </button>
                    <button
                      id="theme-light-btn"
                      className="wm-btn-secondary"
                      style={{
                        flex: 1,
                        borderColor: settings.theme === "light" ? "var(--primary)" : undefined,
                        background: settings.theme === "light" ? "var(--card-hover)" : undefined,
                      }}
                      onClick={() => setSettings((s) => ({ ...s, theme: "light" }))}
                    >
                      <Sun size={12} /> Light
                    </button>
                    <button
                      id="theme-system-btn"
                      className="wm-btn-secondary"
                      style={{
                        flex: 1,
                        borderColor: settings.theme === "system" ? "var(--primary)" : undefined,
                        background: settings.theme === "system" ? "var(--card-hover)" : undefined,
                      }}
                      onClick={() => setSettings((s) => ({ ...s, theme: "system" }))}
                    >
                      <Laptop size={12} /> System
                    </button>
                  </div>
                </div>

              </div>
            </section>

            {/* Section 2: General */}
            <section>
              <div className="wm-section-title">General</div>
              <div className="wm-section-card">
                <div className="wm-setting-row">
                  <div className="wm-setting-info">
                    <span className="wm-setting-title">Open at Login</span>
                    <span className="wm-setting-desc">Start in the menu bar when your Mac starts</span>
                  </div>
                  <div
                    id="toggle-autostart-btn"
                    className={`wm-toggle ${settings.openAtLogin ? "active" : ""}`}
                    onClick={() => setSettings((s) => ({ ...s, openAtLogin: !s.openAtLogin }))}
                  >
                    <div className="wm-toggle-thumb" />
                  </div>
                </div>

              </div>
            </section>

            {/* Section 3: Security */}
            <section>
              <div className="wm-section-title">Security</div>
              <div className="wm-section-card">
                <div className="wm-setting-row">
                  <div className="wm-setting-info">
                    <span className="wm-setting-title">Privacy Mode</span>
                    <span className="wm-setting-desc">Blur codes until you hover or select an account</span>
                  </div>
                  <div
                    id="toggle-privacy-btn"
                    className={`wm-toggle ${settings.privacyMode ? "active" : ""}`}
                    onClick={() => setSettings((s) => ({ ...s, privacyMode: !s.privacyMode }))}
                  >
                    <div className="wm-toggle-thumb" />
                  </div>
                </div>

                <div className="wm-field" style={{ marginTop: 6 }}>
                  <label className="wm-label">Clipboard Auto-Clear Timeout</label>
                  <select
                    id="select-clipboard-timeout"
                    className="wm-input"
                    value={settings.clipboardTimeoutSec}
                    onChange={(e) => setSettings((s) => ({ ...s, clipboardTimeoutSec: Number(e.target.value) }))}
                  >
                    <option value={15}>15 seconds</option>
                    <option value={30}>30 seconds (recommended)</option>
                    <option value={60}>60 seconds</option>
                    <option value={0}>Never clear</option>
                  </select>
                </div>

              </div>
            </section>

            {/* Section 4: Data & Vault Backup */}
            <section>
              <div className="wm-section-title">Backup</div>
              <div className="wm-section-card">
                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  <div style={{ display: "flex", gap: 8 }}>
                    <button id="export-backup-btn" className="wm-btn-secondary" style={{ flex: 1 }} onClick={handleExportBackup}>
                      <FileDown size={13} /> Export JSON
                    </button>
                    <button
                      id="restore-file-btn"
                      className="wm-btn-secondary"
                      style={{ flex: 1 }}
                      onClick={handleRestoreBackup}
                    >
                      <FileUp size={13} /> Restore File
                    </button>
                  </div>
                </div>

                <div className="wm-danger-zone" style={{ marginTop: 8 }}>
                  <div className="wm-danger-header">
                    <AlertTriangle size={14} />
                    <span>Danger Zone</span>
                  </div>
                  <p className="wm-danger-desc">
                    Wiping the vault permanently deletes all accounts from this device.
                  </p>
                  <button
                    id="wipe-vault-btn"
                    className="wm-danger-btn"
                    onClick={handleWipeVault}
                  >
                    <Trash2 size={13} /> Wipe All Accounts
                  </button>
                </div>
              </div>
            </section>

            {/* Section 5: About */}
            <section>
              <div className="wm-section-title">About</div>
              <div className="wm-section-card">
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", paddingBottom: 10, borderBottom: "1px solid var(--border)" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <div className="wm-logo-icon">
                      <ShieldCheck size={13} />
                    </div>
                    <div>
                      <div style={{ fontSize: 12, fontWeight: 600, color: "var(--foreground)" }}>AuthG v{APP_VERSION}</div>
                      <div style={{ fontSize: 10, color: "var(--muted)" }}>Native Desktop Authenticator</div>
                    </div>
                  </div>
                  <button
                    id="check-update-btn"
                    type="button"
                    disabled={updateStatus.state === "checking" || updateStatus.state === "installing"}
                    className="wm-btn-secondary"
                    style={{ fontSize: 11, padding: "5px 10px", gap: 5 }}
                    onClick={handleCheckUpdate}
                  >
                    <RefreshCw size={12} className={updateStatus.state === "checking" ? "spin" : ""} />
                    {updateStatus.state === "checking" ? "Checking..." : "Check for Updates"}
                  </button>
                </div>

                {/* Update status message / prompt */}
                {updateStatus.state === "up-to-date" && (
                  <div style={{ padding: "8px 10px", marginTop: 4, borderRadius: 6, background: "var(--accent)", border: "1px solid var(--border)", display: "flex", alignItems: "center", gap: 6 }}>
                    <Check size={13} style={{ color: "var(--foreground)", flexShrink: 0 }} />
                    <span style={{ fontSize: 11, color: "var(--foreground)", fontWeight: 500 }}>You're on the latest version of AuthG.</span>
                  </div>
                )}

                {updateStatus.state === "error" && (
                  <div style={{ padding: "8px 10px", marginTop: 4, borderRadius: 6, background: "rgba(239, 68, 68, 0.08)", border: "1px solid rgba(239, 68, 68, 0.2)", display: "flex", alignItems: "center", gap: 6 }}>
                    <AlertTriangle size={13} style={{ color: "var(--danger-title)", flexShrink: 0 }} />
                    <span style={{ fontSize: 11, color: "var(--foreground)" }}>{updateStatus.error || "Could not reach update server."}</span>
                  </div>
                )}

                {updateStatus.state === "available" && (
                  <div style={{ padding: "10px", marginTop: 4, borderRadius: 6, background: "rgba(59, 130, 246, 0.08)", border: "1px solid rgba(59, 130, 246, 0.25)", display: "flex", flexDirection: "column", gap: 8 }}>
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                        <Sparkles size={13} style={{ color: "#3b82f6" }} />
                        <span style={{ fontSize: 11, fontWeight: 600, color: "var(--foreground)" }}>AuthG v{updateStatus.version} Available</span>
                      </div>
                      <span style={{ fontSize: 10, color: "var(--muted)" }}>Signed Release</span>
                    </div>
                    {updateStatus.body && (
                      <div style={{ fontSize: 10, color: "var(--muted)", maxHeight: 70, overflowY: "auto", whiteSpace: "pre-line", lineHeight: 1.3 }}>
                        {updateStatus.body}
                      </div>
                    )}
                    <button
                      id="install-update-btn"
                      type="button"
                      className="wm-btn-primary"
                      style={{ fontSize: 11, padding: "6px 12px", justifyContent: "center", width: "100%", gap: 6 }}
                      onClick={handleInstallUpdate}
                    >
                      <Download size={12} /> Install & Relaunch
                    </button>
                  </div>
                )}

                {updateStatus.state === "installing" && (
                  <div style={{ padding: "10px", marginTop: 4, borderRadius: 6, background: "rgba(59, 130, 246, 0.08)", border: "1px solid rgba(59, 130, 246, 0.25)", display: "flex", alignItems: "center", gap: 8, justifyContent: "center" }}>
                    <RefreshCw size={13} className="spin" style={{ color: "#3b82f6" }} />
                    <span style={{ fontSize: 11, fontWeight: 500, color: "var(--foreground)" }}>Downloading update & restarting...</span>
                  </div>
                )}

              </div>
            </section>
          </main>
        </>
      ) : currentView === "help" ? (
        <>
          {/* Help Full Page Header */}
          <header className="wm-page-header" data-tauri-drag-region>
            <button
              id="help-back-btn"
              className="wm-back-btn"
              onClick={() => setCurrentView("vault")}
            >
              <ArrowLeft size={14} />
              <span>Back</span>
            </button>
            <span className="wm-page-title">Help & Guides</span>
            <div style={{ width: 52 }} />
          </header>

          {/* Help Page Content */}
          <main className="wm-page-content" id="help-page">
            <div className="wm-tabs">
              <button
                id="tab-help-google"
                className={`wm-tab ${activeHelpTab === "google" ? "active" : ""}`}
                onClick={() => setActiveHelpTab("google")}
              >
                Google Export
              </button>
              <button
                id="tab-help-shortcuts"
                className={`wm-tab ${activeHelpTab === "shortcuts" ? "active" : ""}`}
                onClick={() => setActiveHelpTab("shortcuts")}
              >
                Shortcuts
              </button>
              <button
                id="tab-help-faq"
                className={`wm-tab ${activeHelpTab === "faq" ? "active" : ""}`}
                onClick={() => setActiveHelpTab("faq")}
              >
                FAQ
              </button>
            </div>

            {/* Tab 1: Google Export */}
            {activeHelpTab === "google" && (
              <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                <div className="wm-help-card">
                  <span style={{ fontSize: 12, fontWeight: 600, color: "var(--foreground)" }}>
                    How to transfer Google Authenticator accounts:
                  </span>
                  
                  <div className="wm-help-step">
                    <div className="wm-step-num">1</div>
                    <div className="wm-step-content">
                      <span>Open <strong>Google Authenticator</strong> on your iOS or Android phone.</span>
                    </div>
                  </div>

                  <div className="wm-help-step">
                    <div className="wm-step-num">2</div>
                    <div className="wm-step-content">
                      <span>Tap the top-right menu icon and choose <strong style={{ color: "var(--foreground)" }}>Transfer accounts → Export accounts</strong>.</span>
                    </div>
                  </div>

                  <div className="wm-help-step">
                    <div className="wm-step-num">3</div>
                    <div className="wm-step-content">
                      <span>Verify your biometric security and select which accounts you wish to export. A large QR code will appear.</span>
                    </div>
                  </div>

                  <div className="wm-help-step">
                    <div className="wm-step-num">4</div>
                    <div className="wm-step-content">
                      <span>Take a screenshot/photo and <strong>press {modKey}V anywhere in AuthG</strong>, or click the <strong>+</strong> button in the vault to upload or scan with camera.</span>
                    </div>
                  </div>
                </div>
              </div>
            )}

            {/* Tab 2: Shortcuts */}
            {activeHelpTab === "shortcuts" && (
              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                <div className="wm-section-card">
                  <div className="wm-setting-row">
                    <span className="wm-setting-title">Focus Search Bar</span>
                    <span className="wm-badge">{modKey} + K</span>
                  </div>
                  <div className="wm-setting-row">
                    <span className="wm-setting-title">Paste QR Screenshot</span>
                    <span className="wm-badge">{modKey} + V</span>
                  </div>
                  <div className="wm-setting-row">
                    <span className="wm-setting-title">Back to Vault / Close Dialog</span>
                    <span className="wm-badge">Esc</span>
                  </div>
                  <div className="wm-setting-row">
                    <span className="wm-setting-title">Copy 2FA Code</span>
                    <span className="wm-badge">Click Card</span>
                  </div>
                  <div className="wm-setting-row">
                    <span className="wm-setting-title">Search, then copy top match</span>
                    <span className="wm-badge">Type + Enter</span>
                  </div>
                  <div className="wm-setting-row">
                    <span className="wm-setting-title">Move between accounts</span>
                    <span className="wm-badge">↑ / ↓</span>
                  </div>
                  <div className="wm-setting-row">
                    <span className="wm-setting-title">Account Details & Delete</span>
                    <span className="wm-badge">Right-click / (i)</span>
                  </div>
                  <div className="wm-setting-row">
                    <span className="wm-setting-title">Quit AuthG</span>
                    <span className="wm-badge">{modKey} + Q</span>
                  </div>
                </div>
              </div>
            )}

            {/* Tab 3: FAQ */}
            {activeHelpTab === "faq" && (
              <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                <div className="wm-help-card">
                  <span style={{ fontSize: 12, fontWeight: 600, color: "var(--foreground)" }}>Will codes match Google Authenticator?</span>
                  <span style={{ fontSize: 11, color: "var(--muted)", lineHeight: 1.4 }}>
                    Yes, 100% identical. Both Google Authenticator and AuthG compute TOTP codes using the open RFC 6238 standard based on current UTC epoch time.
                  </span>
                </div>

                <div className="wm-help-card">
                  <span style={{ fontSize: 12, fontWeight: 600, color: "var(--foreground)" }}>Are my 2FA secret keys sent to the cloud?</span>
                  <span style={{ fontSize: 11, color: "var(--muted)", lineHeight: 1.4 }}>
                    No. Secrets stay on your computer, encrypted with AES-256-GCM. No telemetry or analytics. The only network request is the update check, when you click it.
                  </span>
                </div>

                <div className="wm-help-card">
                  <span style={{ fontSize: 12, fontWeight: 600, color: "var(--foreground)" }}>What happens if I delete an account in Google Authenticator?</span>
                  <span style={{ fontSize: 11, color: "var(--muted)", lineHeight: 1.4 }}>
                    Nothing changes in AuthG — imports only ever add accounts. Delete it here too from the account's details, or use Wipe All Accounts in Settings and re-import to start fresh.
                  </span>
                </div>

                <div style={{ marginTop: 14, paddingTop: 12, borderTop: "1px solid var(--border)", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <button
                    type="button"
                    className="wm-btn-secondary"
                    style={{ fontSize: 11, padding: "5px 9px", gap: 5 }}
                    onClick={() => openExternalUrl("https://authg.abhinavdhakal.com")}
                  >
                    <Globe size={12} /> authg.abhinavdhakal.com <ExternalLink size={10} />
                  </button>
                  <button
                    type="button"
                    className="wm-btn-secondary"
                    style={{ fontSize: 11, padding: "5px 9px", gap: 5, color: "var(--foreground)" }}
                    onClick={() => openExternalUrl("https://buymemomo.com/abhinavdhakal")}
                  >
                    <Heart size={12} className="wm-heart-icon" /> Support Me <ExternalLink size={10} />
                  </button>
                </div>
              </div>
            )}
          </main>
        </>
      ) : (
        <>
          {/* Main Vault Header */}
          <header className="wm-header" data-tauri-drag-region>
            <div className="wm-title" data-tauri-drag-region>
              <div className="wm-logo-icon">
                <ShieldCheck size={13} />
              </div>
              <span>AuthG</span>
            </div>

            <div className="wm-actions">
              <button
                id="help-btn"
                className="wm-btn-icon"
                title="Help & Guides"
                onClick={() => setCurrentView("help")}
              >
                <HelpCircle size={13} />
              </button>

              <button
                id="settings-btn"
                className="wm-btn-icon"
                title="Settings"
                onClick={() => setCurrentView("settings")}
              >
                <SettingsIcon size={13} />
              </button>

              <button
                id="open-import-btn"
                className="wm-btn-icon"
                title="Add or Import Account"
                onClick={() => setIsImportModalOpen(true)}
              >
                <Plus size={14} />
              </button>

              <button
                id="minimize-window-btn"
                className="wm-btn-icon"
                title="Minimize (Hide)"
                onClick={() => tauriInvoke("hide_main_window").catch(() => {})}
              >
                <Minus size={13} />
              </button>

              <button
                id="header-quit-btn"
                className="wm-btn-icon"
                title={`Quit AuthG (${modKey}Q)`}
                onClick={() => tauriInvoke("quit_app").catch(() => {})}
              >
                <Power size={12} />
              </button>
            </div>
          </header>

          {/* Search bar */}
          <div className="wm-search-wrapper">
            <div className="wm-input-group">
              <Search size={13} className="wm-search-icon" />
              <input
                id="search-accounts-input"
                type="text"
                autoFocus
                className="wm-search-input"
                placeholder={`Search accounts (${modKey}K)...`}
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
              />
              {searchQuery && (
                <button
                  className="wm-btn-icon"
                  style={{ position: "absolute", right: 6, padding: 2 }}
                  onClick={() => setSearchQuery("")}
                >
                  <X size={11} />
                </button>
              )}
            </div>
          </div>

          {/* Sync & countdown bar */}
          <div className="wm-ticker-bar">
            <span>
              {filtered.length} {filtered.length === 1 ? "account" : "accounts"}
            </span>
            <div className="wm-ticker-pill">
              <div className={`wm-dot ${tickerClass}`} />
              <span>{secondsRemaining}s</span>
            </div>
          </div>

          {/* Account list or Empty State */}
          <main className="wm-list" id="account-cards-container">
            {filtered.length === 0 ? (
              <div className="wm-empty-state">
                <div className="wm-empty-icon-box">
                  <ScanLine size={22} />
                </div>
                <div>
                  <h4 className="wm-empty-title">
                    {vaultError ? "Couldn't open your vault" : searchQuery ? "No matching accounts" : "No 2FA accounts yet"}
                  </h4>
                  <p className="wm-empty-desc">
                    {vaultError
                      ? `${vaultError}. Nothing will be saved until it opens. Restart AuthG and allow Keychain access.`
                      : searchQuery
                      ? `No accounts found for "${searchQuery}"`
                      : `Import your Google Authenticator export QR code, paste a screenshot with ${modKey}V, or add a key manually.`}
                  </p>
                </div>
                {!searchQuery && !vaultError && (
                  <div style={{ display: "flex", flexDirection: "column", gap: 8, width: "100%", maxWidth: 280, marginTop: 4 }}>
                    <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
                      <button
                        id="empty-paste-btn"
                        className="wm-btn-primary"
                        style={{ justifyContent: "center", fontSize: 11, padding: "8px 10px" }}
                        onClick={() => {
                          showToast(`Press ${modKey}V anywhere to paste QR code from clipboard`);
                        }}
                      >
                        <Upload size={13} /> Paste {modKey}V
                      </button>
                      <button
                        id="empty-file-btn"
                        className="wm-btn-secondary"
                        style={{ justifyContent: "center", fontSize: 11, padding: "8px 10px" }}
                        onClick={() => {
                          setActiveImportTab("qr");
                          setIsImportModalOpen(true);
                        }}
                      >
                        <QrCode size={13} /> Upload QR
                      </button>
                    </div>
                    <div style={{ display: "flex", gap: 8 }}>
                      <button
                        id="empty-manual-btn"
                        className="wm-btn-secondary"
                        style={{ flex: 1, justifyContent: "center", fontSize: 11, padding: "6px 8px" }}
                        onClick={() => {
                          setActiveImportTab("manual");
                          setIsImportModalOpen(true);
                        }}
                      >
                        <Plus size={12} /> Add Manually
                      </button>
                      <button
                        id="empty-help-btn"
                        className="wm-btn-secondary"
                        style={{ flex: 1, justifyContent: "center", fontSize: 11, padding: "6px 8px" }}
                        onClick={() => setCurrentView("help")}
                      >
                        <HelpCircle size={12} /> How it Works
                      </button>
                    </div>
                  </div>
                )}
              </div>
            ) : (
              filtered.map((acc, index) => {
                const info = codes[acc.id];
                const raw = info?.code || "------";
                const formatted = formatCode(raw);

                const isCopied = copiedId === acc.id;
                const isFocused = focusedIndex === index;
                // The bar on top counts 30s periods; other accounts show their own time left
                const ownPeriod = acc.period !== 30 && !!info?.secondsRemaining;

                return (
                  <div
                    key={acc.id}
                    id={`account-card-${acc.id}`}
                    className={`wm-card ${isCopied ? "copied" : ""} ${isFocused ? "focused" : ""}`}
                    onClick={() => copyCode(raw, acc.id)}
                    onDoubleClick={(e) => {
                      e.stopPropagation();
                      setSelectedAccount(acc);
                    }}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      setSelectedAccount(acc);
                    }}
                    title="Click to copy • Double-click or right-click for details"
                  >
                    <div className="wm-card-left">
                      <div className="wm-account-info">
                        <span className="wm-account-issuer">{acc.issuer}</span>
                        <span className="wm-account-name">{acc.name}</span>
                      </div>
                    </div>

                    <div className="wm-card-right">
                      {isCopied ? (
                        <span className="wm-code-copied">
                          <Check size={14} />
                          <span>COPIED</span>
                        </span>
                      ) : (
                        acc.otpType === "HOTP" ? (
                          <span className="wm-code-next" title="Counter-based (HOTP) codes aren't supported yet">HOTP not supported</span>
                        ) : (
                          <span className="wm-code-stack">
                            <span
                              className={`wm-code ${info && info.secondsRemaining <= 5 ? "urgent" : ""} ${settings.privacyMode ? "private" : ""}`}
                            >
                              {formatted}
                            </span>
                            {info?.nextCode && !settings.privacyMode ? (
                              <span className="wm-code-next">
                                next {formatCode(info.nextCode)}
                                {ownPeriod && ` · ${info.secondsRemaining}s`}
                              </span>
                            ) : (
                              ownPeriod && <span className="wm-code-next">{info.secondsRemaining}s left</span>
                            )}
                          </span>
                        )
                      )}
                      <button
                        id={`details-btn-${acc.id}`}
                        className="wm-btn-icon wm-card-info-btn"
                        title="Account details"
                        style={{ padding: 4 }}
                        onClick={(e) => {
                          e.stopPropagation();
                          setSelectedAccount(acc);
                        }}
                      >
                        <Info size={13} />
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </main>
        </>
      )}


      {/* Import / Add Modal */}
      {isImportModalOpen && (
        <div className="wm-modal-overlay">
          <div className="wm-modal">
            <div className="wm-modal-header">
              <div className="wm-modal-title">
                <QrCode size={15} />
                <span>Import / Add Account</span>
              </div>
              <button
                id="close-import-modal-btn"
                className="wm-btn-icon"
                onClick={() => {
                  stopCamera();
                  setIsImportModalOpen(false);
                }}
              >
                <X size={14} />
              </button>
            </div>

            <div className="wm-modal-body">
              <div className="wm-tabs">
                <button
                  id="tab-qr-btn"
                  className={`wm-tab ${activeImportTab === "qr" ? "active" : ""}`}
                  onClick={() => {
                    stopCamera();
                    setActiveImportTab("qr");
                  }}
                >
                  Google Export QR
                </button>
                <button
                  id="tab-manual-btn"
                  className={`wm-tab ${activeImportTab === "manual" ? "active" : ""}`}
                  onClick={() => {
                    stopCamera();
                    setActiveImportTab("manual");
                  }}
                >
                  Manual Key
                </button>
              </div>

              {/* Tab 1: Google Authenticator QR */}
              {activeImportTab === "qr" && (
                <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  <p style={{ fontSize: 11, color: "var(--muted)", lineHeight: 1.4 }}>
                    On your phone: open <strong>Google Authenticator → Transfer accounts → Export</strong>, then upload screenshot, scan with camera, or press <strong>{modKey}V</strong>:
                  </p>

                  {isCameraActive ? (
                    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                      <video
                        ref={videoRef}
                        style={{ width: "100%", height: 160, borderRadius: 6, background: "#000", objectFit: "cover" }}
                        autoPlay
                        playsInline
                        muted
                      />
                      <button className="wm-btn-secondary" onClick={stopCamera}>
                        Stop Camera
                      </button>
                    </div>
                  ) : (
                    <>
                      <button
                        type="button"
                        className={`wm-dropzone ${isDraggingFile ? "dragging" : ""}`}
                        id="qr-dropzone-btn"
                        onClick={async () => {
                          const file = await pickFile("image/*");
                          if (file) await importImage(file);
                        }}
                        onDragOver={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          setIsDraggingFile(true);
                        }}
                        onDragEnter={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          setIsDraggingFile(true);
                        }}
                        onDragLeave={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          setIsDraggingFile(false);
                        }}
                        onDrop={handleDrop}
                      >
                        <Upload size={20} color={isDraggingFile ? "var(--primary)" : "var(--muted)"} />
                        <span style={{ fontSize: 12, fontWeight: 500, color: isDraggingFile ? "var(--primary)" : "var(--foreground)" }}>
                          {isDraggingFile ? "Release to import QR code" : "Drop QR screenshot or click to upload"}
                        </span>
                        <span style={{ fontSize: 10, color: "var(--muted)" }}>
                          Tip: You can also press {modKey}V anytime to paste
                        </span>
                      </button>

                      <button
                        id="start-camera-scan-btn"
                        className="wm-btn-secondary"
                        onClick={() => setIsCameraActive(true)}
                      >
                        <Camera size={13} /> Scan with Camera
                      </button>
                    </>
                  )}
                </div>
              )}

              {/* Tab 2: Manual Key */}
              {activeImportTab === "manual" && (
                <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  <div className="wm-field">
                    <label className="wm-label">Service / Issuer</label>
                    <input
                      id="manual-issuer-input"
                      type="text"
                      className="wm-input"
                      placeholder="e.g. Google, GitHub, Cloudflare"
                      value={manualIssuer}
                      onChange={(e) => setManualIssuer(e.target.value)}
                    />
                  </div>

                  <div className="wm-field">
                    <label className="wm-label">Account Label / Email</label>
                    <input
                      id="manual-name-input"
                      type="text"
                      className="wm-input"
                      placeholder="user@example.com"
                      value={manualName}
                      onChange={(e) => setManualName(e.target.value)}
                    />
                  </div>

                  <div className="wm-field">
                    <label className="wm-label">Secret Key (Base32)</label>
                    <input
                      id="manual-secret-input"
                      type="text"
                      className="wm-input mono"
                      placeholder="JBSWY3DPEHPK3PXP"
                      value={manualSecret}
                      onChange={(e) => setManualSecret(e.target.value)}
                    />
                  </div>

                  <div style={{ display: "flex", gap: 8 }}>
                    <div className="wm-field" style={{ flex: 1 }}>
                      <label className="wm-label">Digits</label>
                      <select
                        id="manual-digits-select"
                        className="wm-input"
                        value={manualDigits}
                        onChange={(e) => setManualDigits(Number(e.target.value))}
                      >
                        <option value={6}>6 digits</option>
                        <option value={8}>8 digits</option>
                      </select>
                    </div>

                    <div className="wm-field" style={{ flex: 1 }}>
                      <label className="wm-label">Algorithm</label>
                      <select
                        id="manual-algo-select"
                        className="wm-input"
                        value={manualAlgo}
                        onChange={(e) => setManualAlgo(e.target.value as any)}
                      >
                        <option value="SHA1">SHA-1</option>
                        <option value="SHA256">SHA-256</option>
                        <option value="SHA512">SHA-512</option>
                      </select>
                    </div>
                  </div>

                  <button
                    id="manual-add-submit-btn"
                    className="wm-btn-primary"
                    style={{ marginTop: 6 }}
                    onClick={handleAddManual}
                  >
                    Add Account
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Account Details & Safe Deletion Modal */}
      {selectedAccount && (
        <div className="wm-modal-overlay">
          <div className="wm-modal" style={{ maxWidth: 350 }}>
            <div className="wm-modal-header">
              <div className="wm-modal-title">
                <Info size={14} />
                <span>Account Details</span>
              </div>
              <button
                id="close-details-modal-btn"
                className="wm-btn-icon"
                onClick={() => setSelectedAccount(null)}
              >
                <X size={14} />
              </button>
            </div>

            <div className="wm-modal-body">
              <div className="wm-field">
                <label className="wm-label">Service / Issuer</label>
                <div style={{ fontSize: 13, fontWeight: 600, color: "var(--foreground)" }}>
                  {selectedAccount.issuer}
                </div>
              </div>

              <div className="wm-field">
                <label className="wm-label">Account Label / Email</label>
                <div style={{ fontSize: 12, color: "var(--muted-foreground)" }}>
                  {selectedAccount.name}
                </div>
              </div>

              <div style={{ display: "flex", gap: 12 }}>
                <div className="wm-field" style={{ flex: 1 }}>
                  <label className="wm-label">Algorithm</label>
                  <div style={{ fontSize: 11, color: "var(--muted-foreground)" }}>
                    {selectedAccount.algorithm || "SHA-1"}
                  </div>
                </div>
                <div className="wm-field" style={{ flex: 1 }}>
                  <label className="wm-label">Digits</label>
                  <div style={{ fontSize: 11, color: "var(--muted-foreground)" }}>
                    {selectedAccount.digits || 6} digits
                  </div>
                </div>
                <div className="wm-field" style={{ flex: 1 }}>
                  <label className="wm-label">Period</label>
                  <div style={{ fontSize: 11, color: "var(--muted-foreground)" }}>
                    {selectedAccount.period || 30}s
                  </div>
                </div>
              </div>

              {/* Danger Zone: Safe Delete */}
              <div className="wm-danger-zone" style={{ marginTop: 8 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 6, color: "var(--primary)" }}>
                  <AlertTriangle size={14} />
                  <span style={{ fontSize: 12, fontWeight: 600 }}>Danger Zone</span>
                </div>
                <p style={{ fontSize: 11, color: "var(--muted)", lineHeight: 1.3 }}>
                  Deleting this account removes its 2FA secret key. Make sure you have backup codes or alternative login methods.
                </p>
                <button
                  id="confirm-delete-account-btn"
                  className="wm-btn-secondary"
                  style={{ color: "var(--primary)", borderColor: "rgba(244, 63, 94, 0.4)" }}
                  onClick={() => {
                    const { id, issuer, name } = selectedAccount;
                    setConfirmRequest({
                      title: "Delete this account?",
                      body: `AuthG will stop generating codes for "${issuer}: ${name}". This can't be undone.`,
                      action: "Delete",
                      onConfirm: () => handleDeleteAccount(id),
                    });
                  }}
                >
                  <Trash2 size={13} /> Delete Account
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Toast */}
      {toast && (
        <div className="wm-toast" id="app-toast" role={toast.error ? "alert" : "status"}>
          {toast.error ? <AlertTriangle size={12} /> : <Check size={12} />}
          <span>{toast.message}</span>
        </div>
      )}

      {confirmRequest && <ConfirmDialog request={confirmRequest} onClose={() => setConfirmRequest(null)} />}
    </div>
  );
}

export default App;
