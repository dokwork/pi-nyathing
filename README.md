# pi-nyathing

A Pi extension that shows a Nyathing animation while the agent is working.

## Animation selection

By default, the extension resolves and sends the absolute path to its bundled
`animations/pi-tetris_64x64.png`. An explicitly configured animation is sent
unchanged. Override it in Pi settings (~/.pi/agent/settings.json):

```json
{
  "nyathing": {
    "animation": "nyan_54x36.png"
  }
}
```

Nyathing accepts an animation either by its name from the list of available
animations or as a full path to a PNG file. The bundled default is resolved
relative to the installed extension, so it works regardless of the current
project directory. Explicit settings are forwarded unchanged as the
`animation` field in the JSON Lines start request.

## Development

- `make format` formats TypeScript source and tests with Prettier.
- `make test` runs the tests with Node.js TypeScript type stripping.
