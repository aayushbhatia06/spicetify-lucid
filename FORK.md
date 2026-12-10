# Lucid, WinUI 3 fork

Fork of [sanoojes/spicetify-lucid](https://github.com/sanoojes/spicetify-lucid) tuned for a WinUI 3 look and Lucid's light mode on Windows. Branch `winui`.

## Changes

| Area | Change |
|---|---|
| Top bar | 48px tall instead of 68px. Home, Marketplace and history buttons are 32px subtle WinUI buttons (transparent, hover fill, 4px corners) instead of 52px bordered cards that scale and re-round on hover. |
| Search | WinUI AutoSuggestBox: 32px, 4px corners, control fill, strong bottom stroke, accent underline on focus. |
| Account | 28px round picture, no card. |
| Panels | 8px corners instead of 16px (WinUI overlay radius). |
| Window buttons | Optional WinUI caption buttons (UI Settings, Window Controls). They hide Spotify's dark native buttons through `DesktopUpdateUi.SetButtonsVisibility` and drive the window through `DesktopWindowState`. If Spotify rejects a call or the window state does not change, the native buttons come back and the setting turns off. |
| Titlebar height | Each titlebar channel is tried on its own, so one failing channel no longer skips the window-control backdrop. |
| Light mode | Hover tints and icons were white (invisible on light surfaces); status text was pale red, orange and blue; header, library and fullscreen backdrops darkened to 70 to 90 percent; podcast icons mixed the accent with white; tooltips were dark glass. All fixed for `theme="light"`. |

All WinUI styling sits behind **UI Settings, WinUI 3, WinUI 3 Style** (on by default). Light mode fixes apply whenever Lucid's light mode is on.

## Build and install

```powershell
$env:SPICETIFY_SKIP = "true"; bun install; bun run build:theme
```

Copy `dist\user.css`, `dist\theme.js` and `color.ini` to `%APPDATA%\spicetify\Themes\Lucid`, then run `spicetify apply`.
