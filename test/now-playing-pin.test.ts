import { describe, expect, test } from "bun:test";
import { validateLayout, MEDIA_APP_SUGGESTIONS } from "../src/config";
import { friendlyPlayerName, parsePlayerctl } from "../src/media";
import { pinnedMedia } from "../web/deck/src/now-playing-utils";

// A Now playing tile can be pinned to one player (item.media.app): only that app's track is shown, and the tile is empty when another
// app is the one playing — no falling back to it, which is what the owner asked for on 2026-12-02. YouTube in Chrome counts as "Chrome".
describe("pinning the player", () => {
  const page = (media: unknown) => ({ version: 1, pages: [{ id: "p", name: "P", columns: 4, rows: 2, items: [{ id: "np", kind: "widget", widget: "nowplaying", w: 4, h: 2, media }] }] });
  const item = (media: unknown) => (validateLayout(page(media)).pages[0]!.items[0] as any).media;

  test("any player name round-trips (Spotify, Chrome, a name typed by hand) and an empty option is dropped", () => {
    expect(item({ app: "Spotify" })).toEqual({ app: "Spotify" });
    expect(item({ app: "Chrome" })).toEqual({ app: "Chrome" });
    expect(item({ app: "YouTube Music" })).toEqual({ app: "YouTube Music" });
    expect(item({ app: "  Chrome  " })).toEqual({ app: "Chrome" });
    expect(item({})).toBeUndefined();
    expect(item(undefined)).toBeUndefined();
  });
  test("a name that is empty or too long, or a wrong shape, is refused", () => {
    expect(() => validateLayout(page({ app: "   " }))).toThrow("media.app must be a player name");
    expect(() => validateLayout(page({ app: "x".repeat(41) }))).toThrow("media.app must be a player name");
    expect(() => validateLayout(page(["Spotify"]))).toThrow("media must be an object");
  });
  test("media options are dropped on another widget", () => {
    const l = validateLayout({ version: 1, pages: [{ id: "p", name: "P", columns: 4, rows: 1, items: [{ id: "c", kind: "widget", widget: "cpu", media: { app: "Spotify" } }] }] });
    expect((l.pages[0]!.items[0] as any).media).toBeUndefined();
  });
  test("the picker offers the apps the readers report, Spotify and Music first", () => {
    for (const n of ["Spotify", "Music", "Chrome", "Firefox", "VLC", "YouTube Music"]) expect(MEDIA_APP_SUGGESTIONS).toContain(n);
    expect(MEDIA_APP_SUGGESTIONS.slice(0, 2)).toEqual(["Spotify", "Music"]);
  });
  test("a pinned tile keeps its own app and drops every other one", () => {
    const spotify = { app: "Spotify", title: "Song" };
    const music = { app: "Music", title: "Other" };
    const chrome = { app: "Chrome", title: "A video" };
    expect(pinnedMedia(spotify, "Spotify")).toEqual(spotify);
    expect(pinnedMedia(music, "Spotify")).toBeNull();
    expect(pinnedMedia(chrome, "Spotify")).toBeNull();
    expect(pinnedMedia(chrome, "Chrome")).toEqual(chrome);
    expect(pinnedMedia(spotify, "Chrome")).toBeNull();
    expect(pinnedMedia(null, "Spotify")).toBeNull();
  });
  test("the match ignores case and surrounding spaces (Linux reports chromium, a typed name may differ)", () => {
    expect(pinnedMedia({ app: "Chrome", title: "x" }, "chrome")).toEqual({ app: "Chrome", title: "x" });
    expect(pinnedMedia({ app: "Chrome", title: "x" }, "  Chrome ")).toEqual({ app: "Chrome", title: "x" });
    expect(pinnedMedia({ app: "YouTube Music", title: "x" }, "youtube music")).toEqual({ app: "YouTube Music", title: "x" });
  });
  test("without a pin nothing is filtered", () => {
    const music = { app: "Music", title: "Other" };
    expect(pinnedMedia(music, undefined)).toEqual(music);
    expect(pinnedMedia(music, "   ")).toEqual(music);
    expect(pinnedMedia({ title: "no app" }, undefined)).toEqual({ title: "no app" });
  });
  test("a pinned tile also drops another app's last track", () => {
    expect(pinnedMedia({ app: "Music", title: "Yesterday" }, "Spotify")).toBeNull();
    expect(pinnedMedia({ app: "Spotify", title: "Yesterday" }, "Spotify")).toEqual({ app: "Spotify", title: "Yesterday" });
  });
});

// Linux players report MPRIS names; one friendly name everywhere is what a pin matches against.
describe("linux player names", () => {
  test("chromium, firefox, vlc, spotify and the instance suffix become the names macOS and Windows use", () => {
    expect(friendlyPlayerName("chromium")).toBe("Chrome");
    expect(friendlyPlayerName("chrome")).toBe("Chrome");
    expect(friendlyPlayerName("google-chrome")).toBe("Chrome");
    expect(friendlyPlayerName("firefox")).toBe("Firefox");
    expect(friendlyPlayerName("brave")).toBe("Brave");
    expect(friendlyPlayerName("msedge")).toBe("Edge");
    expect(friendlyPlayerName("spotify")).toBe("Spotify");
    expect(friendlyPlayerName("vlc")).toBe("VLC");
    expect(friendlyPlayerName("mpv.instance42")).toBe("mpv");
    expect(friendlyPlayerName("rhythmbox")).toBe("Rhythmbox");
    expect(friendlyPlayerName("")).toBe("Player");
    expect(friendlyPlayerName("someplayer")).toBe("Someplayer");
  });
  test("parsePlayerctl carries the friendly name", () => {
    const US = "\u001f";
    const line = ["chromium", "Playing", "A video", "A channel", "", "5000000", "200000000", ""].join(US);
    expect(parsePlayerctl(line)?.app).toBe("Chrome");
  });
});
