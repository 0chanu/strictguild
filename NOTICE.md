# Notices

strictguild is released under the [MIT License](LICENSE). It includes or refers to the following third-party material.

## Discord OpenAPI specification

`official/openapi.json` is an unmodified copy of `specs/openapi.json` from [discord/discord-api-spec](https://github.com/discord/discord-api-spec), at the commit recorded in `official/source.json`. It is © 2023 Discord and distributed under the MIT License, reproduced in [`official/LICENSE-discord-api-spec`](official/LICENSE-discord-api-spec).

## Discord developer documentation

The rules in `rules/catalog.json` are written in our own words. Each rule refers to a section of [discord/discord-api-docs](https://github.com/discord/discord-api-docs) by file path, heading and a SHA-256 fingerprint of the section, so that changes can be detected. The documentation text is licensed under CC BY-SA 4.0 and is not copied into this repository. `npm run drift` downloads it at run time to compare fingerprints and print changed lines.

## Trademarks

strictguild is not affiliated with, endorsed by, or sponsored by Discord Inc. "Discord" is a trademark of Discord Inc. and is used only to describe what this project works with.
