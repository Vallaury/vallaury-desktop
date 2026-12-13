import { app, BrowserWindow, globalShortcut, ipcMain, Menu, nativeTheme, screen, session, shell, type WebContents } from "electron";
import { join } from "node:path";
import { canOpenOutside, isInside, siteUrl, userAgent } from "./origin";
import * as autostart from "./autostart";
import { portableFile } from "./autostart";
import { keepsRunning, trayUsable } from "./background";
import * as store from "./store";
import * as tray from "./tray";
import { attach as contextMenu } from "./context-menu";
import * as device from "./device";
import { isSigninLink, linkIn, openTarget } from "./deeplink";
import { begin, finish, isPlainStart, passkeyUrl, startUrl, type Pending } from "./signin";
import * as updates from "./updates";
import * as find from "./find";
import { mayRest, NOTHING_TYPED, REST_AFTER_MS } from "./rest";
import { startHiddenAfterUpdate } from "./update-policy";
import { DEFAULT_SIZE, load, save } from "./window-state";
import { clamp, step, zoomKey, type Move } from "./zoom";

// Windows shows notifications and groups the taskbar button by this id; it must match the installer's.
if (process.platform === "win32") app.setAppUserModelId("it.vallaury.desktop");
app.setName("Vallaury");
app.setAboutPanelOptions({ applicationName: "Vallaury", applicationVersion: app.getVersion(), copyright: "© 2026 the Vallaury project. GPL-3.0-only.", website: "https://github.com/Vallaury/vallaury-desktop" });

const SITE = siteUrl(process.env.VALLAURY_URL, app.isPackaged);
/** Behind the page until it paints: the colour of the last page seen, so neither theme ever flashes. */
const pageBackground = () => store.get().background_color || (nativeTheme.shouldUseDarkColors ? "#101112" : "#ffffff");
/** A page that has not painted by now (slow network) gets its window anyway: a click must never look ignored. */
const SHOW_AFTER_MS = 900;
/** Permissions the site may ask for. Everything else is refused without asking (the camera, the microphone and the location are not used yet). */
const PERMISSIONS = new Set(["notifications", "clipboard-sanitized-write", "fullscreen"]);

let win: BrowserWindow | null = null;
let quitting = false;
/** The window was let go to save memory: closing it then must not quit the app. */
let resting = false;
let early: string | undefined;
let pending: Pending | null = null;
let bridge: ReturnType<typeof device.setUp> | null = null;
let trayIcon: ReturnType<typeof tray.create> | null = null;
let updater: ReturnType<typeof updates.start> | null = null;

const usable = () => trayUsable(process.platform, process.env.XDG_CURRENT_DESKTOP, process.env.VALLAURY_TRAY);
/** Closing the window hides it (instead of quitting) when a linked computer has notifications to deliver. */
const staysInBackground = () => keepsRunning({ background: store.get().background, linked: Boolean(bridge?.notifications.linked()), notifications: Boolean(bridge?.notifications.get()) });

if (!app.requestSingleInstanceLock()) {
    app.quit();
} else {
    app.on("second-instance", (_event, argv) => {
        show();
        handleLink(linkIn(argv.slice(1), SITE));
    });
    app.on("open-url", (event, url) => {
        event.preventDefault();
        // macOS can deliver the link that started the app before it is ready: it waits, and is handled once the window exists.
        if (!app.isReady()) {
            early = url;
            return;
        }
        show();
        handleLink(url);
    });
    app.on("before-quit", () => (quitting = true));
    app.on("window-all-closed", () => {
        if (!resting) app.quit();
    });
    app.on("will-quit", () => globalShortcut.unregisterAll());
    app.on("activate", () => show());
    app.on("web-contents-created", (_e, contents) => lockDown(contents));
    void app.whenReady().then(start);
}

function start() {
    // The site decides light or dark; "system" in the Profile must see the real system.
    nativeTheme.themeSource = "system";
    // Italian first; the dictionaries come with the system on macOS and are fetched by Chromium elsewhere.
    session.defaultSession.setSpellCheckerLanguages(["it", "en-US"].filter((l) => session.defaultSession.availableSpellCheckerLanguages.includes(l)));
    const ua = userAgent(session.defaultSession.getUserAgent(), app.getVersion(), process.platform);
    session.defaultSession.setUserAgent(ua);
    session.defaultSession.setPermissionRequestHandler((contents, permission, allow) => allow(PERMISSIONS.has(permission) && isInside(contents.getURL(), SITE)));
    session.defaultSession.setPermissionCheckHandler((_contents, permission, origin) => PERMISSIONS.has(permission) && isInside(origin, SITE));
    if (portableFile) app.setAsDefaultProtocolClient("vallaury", portableFile, []); // not the temporary copy the portable .exe runs from
    else if (app.isPackaged) app.setAsDefaultProtocolClient("vallaury");
    else app.setAsDefaultProtocolClient("vallaury", process.execPath, [app.getAppPath()]);
    ipcMain.handle("google-signin", (event) => {
        // Only the site's own page, in the top frame, may start it.
        const frame = event.senderFrame;
        if (!frame || frame !== event.sender.mainFrame || !isInside(frame.url, SITE)) return;
        startGoogle();
    });
    ipcMain.handle("passkey-signin", (event) => {
        const frame = event.senderFrame;
        if (!frame || frame !== event.sender.mainFrame || !isInside(frame.url, SITE)) return;
        startPasskey();
    });
    // The menu carries the keyboard shortcuts; on Windows and Linux its grey bar is never drawn (the entries are in the page, the tray and the right click).
    Menu.setApplicationMenu(buildMenu());
    find.setUp();
    trayIcon = tray.create({
        show,
        open: (path) => openPage(path),
        quit: () => app.quit(),
        state: () => ({ linked: Boolean(bridge?.notifications.linked()), notifications: Boolean(bridge?.notifications.get()), autostart: autostart.isOn() }),
        toggleNotifications: () => bridge?.notifications.set(!bridge.notifications.get()),
        toggleAutostart: () => {
            autostart.set(!autostart.isOn());
            syncTray();
        },
        window: () => win,
    });
    bridge = device.setUp({
        site: SITE,
        window: () => win,
        open: openPage,
        onChange: syncTray,
        // A notification arrived while the window was not in front: it counts until the person looks.
        onShown: () => {
            if (!win?.isVisible() || !win.isFocused()) trayIcon?.setUnread(trayIcon.unread + 1);
        },
    });
    syncTray();
    session.defaultSession.on("will-download", (_e, item) => {
        item.once("done", (_event, state) => {
            if (state === "completed") bridge?.saved(item.getSavePath(), item.getFilename());
        });
    });
    // A new version of the app starts from clean kept files (service worker, its caches, the HTTP cache), so it never runs on the scripts of the one before. Sign-in cookies stay.
    void forgetOldFiles().finally(() => {
        // Started with the computer, to wait in the tray: no window is made until the person asks for one.
        if (autostart.startedHidden() && staysInBackground() && usable()) resting = true;
        else {
            void session.defaultSession.preconnect({ url: SITE });
            create();
        }
        // From anywhere on the computer, while the app runs. Some Linux desktops do not allow it: then it is simply not there.
        globalShortcut.register("CommandOrControl+Alt+Shift+N", () => openPage("/notes/capture"));
        bridge?.start();
        updater = updates.start({ site: SITE, beforeInstall: () => (quitting = true), windowHidden: () => !win || win.isDestroyed() || !win.isVisible() || win.isMinimized() });
        handleLink(early ?? linkIn(process.argv.slice(1), SITE));
    });
}

async function forgetOldFiles() {
    if (store.get().ran === app.getVersion()) return;
    try {
        await session.defaultSession.clearCache();
        await session.defaultSession.clearStorageData({ storages: ["serviceworkers", "cachestorage"] });
    } catch {
        /* the files are then simply replaced as they change */
    }
    store.set({ ran: app.getVersion() });
}

/** The icon in the tray follows the setting (and whether this desktop can show one). */
function syncTray() {
    trayIcon?.visible(store.get().background && usable());
    trayIcon?.refresh();
}

function openPage(path: string) {
    show();
    void win?.webContents.loadURL(new URL(path, SITE).href);
}

function stateFile() {
    return join(app.getPath("userData"), "window-state.json");
}

function create(asked = false) {
    resting = false;
    const remembered = load(stateFile(), screen.getAllDisplays().map((d) => d.workArea));
    win = new BrowserWindow({
        ...(remembered?.bounds ?? DEFAULT_SIZE),
        minWidth: 480,
        minHeight: 600,
        show: false,
        backgroundColor: pageBackground(),
        title: "Vallaury",
        icon: join(__dirname, "..", "assets", "icon.png"),
        webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, preload: join(__dirname, "preload.js"), webviewTag: false, spellcheck: true },
    });
    win.setMenuBarVisibility(false);
    if (remembered?.maximized && !(autostart.startedHidden() && !asked)) win.maximize();
    const w = win;
    // Shown once the first page is painted, so the window never opens as a blank sheet.
    // Also hidden after the app restarted itself to install an update while nobody was looking: the update must not pop a window up.
    const hidden = !asked && (autostart.startedHidden() || startHiddenAfterUpdate({ mark: store.get().quietAt, now: Date.now() })) && staysInBackground();
    if (store.get().quietAt) store.set({ quietAt: 0 });
    if (!hidden) {
        const late = setTimeout(() => !w.isDestroyed() && w.show(), SHOW_AFTER_MS);
        w.once("ready-to-show", () => {
            clearTimeout(late);
            w.show();
        });
        w.once("closed", () => clearTimeout(late));
    }
    const remember = () => {
        if (w.isDestroyed() || w.isMinimized() || w.isFullScreen()) return;
        save(stateFile(), { bounds: w.getNormalBounds(), maximized: w.isMaximized() });
    };
    w.on("close", (event) => {
        remember();
        if (quitting || !staysInBackground()) return;
        event.preventDefault();
        w.hide();
        restLater(w);
        // Said once, when it first happens: the app is still there, and how to really close it.
        if (!store.get().noted) {
            store.set({ noted: true });
            const how = !usable() ? "premi Ctrl+Q" : `usa ${process.platform === "darwin" ? "l'icona nella barra dei menu" : "l'icona nella barra di sistema"} e scegli Esci`;
            bridge?.tell("Vallaury resta attivo", `Ti avvisa dei cambiamenti anche a finestra chiusa. Per chiuderlo davvero ${how}.`);
        }
    });
    // Windows: the system is shutting down, so closing must not be held back.
    w.on("query-session-end" as never, () => (quitting = true));
    w.webContents.on("before-input-event", (event, input) => {
        const move = zoomKey(input, process.platform === "darwin");
        if (move) {
            event.preventDefault();
            zoom(move);
            return;
        }
        if (input.type === "keyDown" && input.key === "F5") {
            event.preventDefault();
            w.webContents.reload();
            return;
        }
        // Without a tray there is no "Quit" entry, so Ctrl+Q is the way out.
        if (input.type === "keyDown" && input.control && !input.alt && !input.shift && input.key.toLowerCase() === "q" && process.platform !== "darwin") {
            event.preventDefault();
            app.quit();
        }
    });
    w.on("focus", () => trayIcon?.setUnread(0));
    w.on("show", () => trayIcon?.setUnread(0));
    w.on("resized", remember);
    w.on("moved", remember);
    w.on("maximize", remember);
    w.on("unmaximize", remember);
    w.on("closed", () => {
        win = null;
        if (!quitting && !resting && process.platform !== "darwin") app.quit();
    });
    w.webContents.on("did-fail-load", (_e, code, _desc, url, isMain) => {
        // -3 is a navigation that was replaced by another one; not a failure.
        if (isMain && code !== -3 && !url.startsWith("file:")) void showError(w.webContents, url, "offline");
    });
    w.webContents.on("did-navigate", (_e, url, status) => {
        if (status >= 500 && isInside(url, SITE)) void showError(w.webContents, url, "server");
    });
    // Ctrl and the mouse wheel (or a pinch on a touchpad).
    w.webContents.on("zoom-changed", (_e, direction) => zoom(direction));
    w.webContents.on("did-navigate", () => w.webContents.setZoomFactor(clamp(store.get().zoom)));
    w.webContents.on("did-finish-load", () => {
        w.webContents.setZoomFactor(clamp(store.get().zoom));
        void keepBackground(w);
    });
    contextMenu(w.webContents, (url) => isInside(url, SITE));
    // The page process died or hung: the same screen as for a lost connection, which reloads by itself.
    w.webContents.on("render-process-gone", (_e, details) => {
        if (details.reason !== "clean-exit") void showError(w.webContents, w.webContents.getURL(), "server");
    });
    // The page stopped answering: after ten seconds it is restarted, which ends in the same screen (it reloads by itself) instead of a window that never responds.
    let stuck: ReturnType<typeof setTimeout> | undefined;
    w.on("unresponsive", () => {
        clearTimeout(stuck);
        stuck = setTimeout(() => {
            if (!w.isDestroyed()) w.webContents.forcefullyCrashRenderer();
        }, 10_000);
    });
    w.on("responsive", () => clearTimeout(stuck));
    // The back and forward buttons of a mouse or keyboard (Windows sends these as app commands).
    w.on("app-command", (_e, command) => {
        if (command === "browser-backward") w.webContents.navigationHistory.goBack();
        if (command === "browser-forward") w.webContents.navigationHistory.goForward();
    });
    w.webContents.on("did-navigate", () => bridge?.navigated());
    w.webContents.on("did-navigate-in-page", () => bridge?.navigated());
    void w.loadURL(restingOn && isInside(restingOn, SITE) ? restingOn : SITE);
    restingOn = null;
}

function zoom(move: Move) {
    if (!win || win.isDestroyed()) return;
    const factor = step(store.get().zoom, move);
    store.set({ zoom: factor });
    win.webContents.setZoomFactor(factor);
    // Said on screen, with the way back, so a size changed by accident is never a mystery.
    const text = factor === 1 ? "100%" : `${Math.round(factor * 100)}% · Ctrl+0 per tornare`;
    const label = process.platform === "darwin" ? text.replace("Ctrl+0", "⌘0") : text;
    void win.webContents
        .executeJavaScript(
            `(() => { let n = document.getElementById("vl-zoom"); if (!n) { n = document.createElement("div"); n.id = "vl-zoom"; n.setAttribute("role", "status"); Object.assign(n.style, { position: "fixed", top: "16px", left: "50%", transform: "translateX(-50%)", zIndex: "2147483647", padding: "8px 14px", borderRadius: "999px", background: "rgba(20,20,22,.86)", color: "#fff", font: "600 13px system-ui, sans-serif", pointerEvents: "none" }); document.body.appendChild(n); } n.textContent = ${JSON.stringify(label)}; clearTimeout(window.__vlZoom); window.__vlZoom = setTimeout(() => n.remove(), 1600); })()`,
        )
        .catch(() => undefined);
}

/** Remembers the colour behind the site's page for the next start. */
async function keepBackground(w: BrowserWindow) {
    if (w.isDestroyed() || !isInside(w.webContents.getURL(), SITE)) return;
    const colour: unknown = await w.webContents.executeJavaScript("getComputedStyle(document.body).backgroundColor").catch(() => "");
    const rgb = typeof colour === "string" ? /^rgb\((\d+), (\d+), (\d+)\)$/.exec(colour) : null;
    if (!rgb) return;
    const hex = "#" + rgb.slice(1).map((n) => Number(n).toString(16).padStart(2, "0")).join("");
    if (hex !== store.get().background_color) store.set({ background_color: hex });
}

function showError(contents: WebContents, url: string, why: "offline" | "server") {
    if (contents.isDestroyed()) return;
    return contents.loadFile(join(__dirname, "pages", "offline.html"), { query: { to: isInside(url, SITE) ? url : SITE, why } });
}

/** A window left hidden for long is let go; the tray and the notifications go on, and opening it makes a new one on the same page. */
let restingOn: string | null = null;
function restLater(w: BrowserWindow) {
    // Without a tray icon the app is only reopened from the launcher, which works the same: second-instance makes the window.
    const timer = setTimeout(async () => {
        if (w.isDestroyed() || w.isVisible()) return;
        const contents = w.webContents;
        if (contents.isLoading() || contents.isCurrentlyAudible() || !mayRest(contents.getURL())) return;
        const idle: unknown = await contents.executeJavaScript(NOTHING_TYPED).catch(() => false);
        if (idle !== true || w.isDestroyed() || w.isVisible()) return;
        restingOn = contents.getURL();
        resting = true;
        w.destroy();
    }, REST_AFTER_MS);
    w.once("show", () => clearTimeout(timer));
    w.once("closed", () => clearTimeout(timer));
}

function show() {
    if (!win) return create(true);
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
}

/** Links of the form vallaury://... come from the system: the browser coming back from Google, later a notification. */
function handleLink(link: string | undefined) {
    if (!link) return;
    const target = openTarget(link, SITE);
    if (target) {
        show();
        void win?.webContents.loadURL(target);
        return;
    }
    const next = finish(link, pending, SITE);
    if (!next) {
        // A sign-in link arrived that this app did not ask for, or too late: say so, so the person is not left waiting.
        if (isSigninLink(link)) bridge?.tell("Accesso non completato", "Il collegamento è scaduto o non era per questa app. Riprova dalla pagina di accesso.");
        return;
    }
    pending = null;
    show();
    void win?.webContents.loadURL(next);
}

/** Passkey sign-in: the system browser asks for the passkey and hands a one-time code back, exactly like Google. */
function startPasskey() {
    pending = begin();
    void shell.openExternal(passkeyUrl(SITE, pending));
}

/** The Google step always goes through the hand-back, even when the page links to it directly (a click before the page is ready, an old cached page). */
function startGoogle() {
    pending = begin();
    void shell.openExternal(startUrl(SITE, pending));
}

/** Every window the app ever makes: stays on the site, hands the rest to the system browser, accepts no embedded views. */
function lockDown(contents: WebContents) {
    contents.on("will-attach-webview", (e) => e.preventDefault());
    // A redirect of the page itself that leads off the site goes to the system browser too.
    contents.on("will-redirect", (e) => {
        if (!e.isMainFrame || isInside(e.url, SITE) || !isInside(contents.getURL(), SITE)) return;
        e.preventDefault();
        if (canOpenOutside(e.url)) void shell.openExternal(e.url);
    });
    contents.on("will-navigate", (e, url) => {
        if (isPlainStart(url, SITE)) {
            e.preventDefault();
            startGoogle();
            return;
        }
        if (isInside(url, SITE)) return;
        e.preventDefault();
        if (canOpenOutside(url)) void shell.openExternal(url);
    });
    contents.setWindowOpenHandler(({ url }) => {
        if (isPlainStart(url, SITE)) {
            startGoogle();
        } else if (url === "about:blank") {
            // A page the site fills itself (a print view): allowed as a plain, locked-down window of the app.
            return { action: "allow", overrideBrowserWindowOptions: { autoHideMenuBar: true, webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false } } };
        } else if (isInside(url, SITE)) {
            setImmediate(() => void win?.webContents.loadURL(url));
        } else if (canOpenOutside(url)) {
            void shell.openExternal(url);
        }
        return { action: "deny" };
    });
}

function buildMenu() {
    const mac = process.platform === "darwin";
    // Italian, like the site and the Android app, until the person picks another language in the Profile.
    const it = true;
    return Menu.buildFromTemplate([
        ...(mac ? [{ role: "appMenu" as const }] : []),
        { label: "File", submenu: [mac ? { role: "close" as const } : { role: "quit" as const }] },
        { role: "editMenu" as const },
        { label: "Cerca", submenu: [{ label: "Cerca nella pagina", accelerator: "CmdOrCtrl+F", click: () => win && find.show(win) }] },
        {
            label: it ? "Visualizza" : "View",
            submenu: [
                { role: "reload" as const },
                { role: "forceReload" as const },
                { type: "separator" as const },
                // The keys are read in before-input-event; here they are only written next to the entry.
                { label: "Dimensione normale", accelerator: "CmdOrCtrl+0", registerAccelerator: false, click: () => zoom("reset") },
                { label: "Ingrandisci", accelerator: "CmdOrCtrl+Plus", registerAccelerator: false, click: () => zoom("in") },
                { label: "Rimpicciolisci", accelerator: "CmdOrCtrl+-", registerAccelerator: false, click: () => zoom("out") },
                { type: "separator" as const },
                { role: "togglefullscreen" as const },
            ],
        },
        {
            label: it ? "Vai" : "Go",
            submenu: [
                { label: it ? "Indietro" : "Back", accelerator: mac ? "Cmd+[" : "Alt+Left", click: () => win?.webContents.navigationHistory.goBack() },
                { label: it ? "Avanti" : "Forward", accelerator: mac ? "Cmd+]" : "Alt+Right", click: () => win?.webContents.navigationHistory.goForward() },
            ],
        },
        { role: "windowMenu" as const },
        {
            role: "help" as const,
            submenu: [
                { label: "Informazioni su Vallaury", click: () => app.showAboutPanel() },
                ...(app.isPackaged ? [{ label: "Cerca aggiornamenti", click: () => void updater?.check(true) }] : []),
                { label: "Informativa sulla privacy", click: () => void shell.openExternal(`${SITE}/privacy`) },
                { label: "Segnala un problema dell'app", click: () => void shell.openExternal("https://github.com/Vallaury/vallaury-desktop/issues/new/choose") },
            ],
        },
    ]);
}
