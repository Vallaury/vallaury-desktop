import { BrowserWindow, ipcMain, WebContentsView } from "electron";
import { join } from "node:path";

/**
 * "Find in page". The bar is the app's own small view laid over the page, so what is typed in it is never found as page text.
 * Pages with their own Ctrl+F (the Tutor) take the key first and this one does not open.
 */
const SIZE = { width: 340, height: 52 };
let open: { win: BrowserWindow; view: WebContentsView } | null = null;

const place = () => {
    if (!open) return;
    const [width = 0] = open.win.getContentSize();
    open.view.setBounds({ x: Math.max(0, width - SIZE.width - 16), y: 12, ...SIZE });
};

export function show(win: BrowserWindow) {
    if (open?.win === win) {
        open.view.webContents.focus();
        return;
    }
    close();
    const view = new WebContentsView({ webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, preload: join(__dirname, "find-preload.js") } });
    view.setBackgroundColor("#00000000");
    open = { win, view };
    win.contentView.addChildView(view);
    place();
    win.on("resize", place);
    win.once("closed", () => (open = null));
    win.webContents.once("did-start-navigation", close);
    win.webContents.on("found-in-page", report);
    view.webContents.once("did-finish-load", () => view.webContents.focus());
    void view.webContents.loadFile(join(__dirname, "pages", "find.html"));
}

function report(_e: unknown, result: Electron.Result) {
    open?.view.webContents.send("find-count", result.activeMatchOrdinal, result.matches);
}

export function close() {
    if (!open) return;
    const { win, view } = open;
    open = null;
    if (!win.isDestroyed()) {
        win.off("resize", place);
        win.webContents.off("found-in-page", report);
        win.webContents.off("did-start-navigation", close);
        win.webContents.stopFindInPage("clearSelection");
        win.contentView.removeChildView(view);
        win.webContents.focus();
    }
    view.webContents.close();
}

export function setUp() {
    // Only the bar itself may ask.
    const mine = (e: Electron.IpcMainEvent) => open !== null && e.sender === open.view.webContents;
    ipcMain.on("find", (e, text: unknown, forward: unknown, again: unknown) => {
        if (!mine(e) || !open) return;
        if (typeof text !== "string" || !text) {
            open.win.webContents.stopFindInPage("clearSelection");
            open.view.webContents.send("find-count", 0, 0);
            return;
        }
        // In Electron "findNext" true starts a new search; false moves within the current one.
        open.win.webContents.findInPage(text.slice(0, 200), { forward: forward !== false, findNext: again !== true });
    });
    ipcMain.on("find-close", (e) => {
        if (mine(e)) close();
    });
}
