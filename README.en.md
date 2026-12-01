# X Media Downloader

[한국어](README.md)

A Chrome/Edge extension that saves the images (original quality), GIFs (converted to `.gif`), and videos (highest-quality `.mp4`) of an X (Twitter) post into a chosen subfolder with one click.

## Features

- **Images**: batch download at original quality (`name=orig`)
- **GIFs**: converted to real `.gif` files in the browser before saving (can be switched to saving as `.mp4` in the settings)
- **Videos**: download the highest-bitrate `.mp4`
- **Folder presets**: register subfolder presets in the popup, then pick a folder straight from the post's button by hovering or right-clicking (or via a click menu) without moving the cursor away
- **File names and folders**: automatic per-`@username` subfolders and a choice of file name formats

## Installation and usage

Requires Chrome or Edge 116 or later (`minimum_chrome_version` in `manifest.json`).

1. Open `chrome://extensions` (Edge: `edge://extensions`) and turn on **Developer mode**
2. Click **Load unpacked** and select this folder
3. Set up folder presets and the button behavior from the toolbar icon, then use the download button at the bottom of posts on `x.com`
