# homebridge-e-note-ion

A Homebridge plugin that shows an [e-note-ion](https://github.com/JasonPuglisi/e-note-ion) scheduler's Quiet and Public
modes as switches in Apple Home. TypeScript, no runtime dependencies: keep it that way.

Open work is in [GitHub Issues](https://github.com/JasonPuglisi/homebridge-e-note-ion/issues).

## The contract with e-note-ion

e-note-ion owns these formats, and its `docs/homebridge.md` describes them. `test/` holds copies of what it really
sends. When a format changes there, update the tests here first.

| Direction | Request | Handled in |
|---|---|---|
| Set a mode | `POST /webhook/scheduler` with `{"action": "quiet"}`, `wake`, `public` or `private`. Replies in plain text, not JSON | `src/client.ts` |
| Read modes | `GET /state`. Only `modes` is used; the other fields can be `null` | `src/client.ts` |
| Get a push | `POST` with `{"characteristic": "quiet", "value": true}`, or `public` | `src/pushServer.ts` |

People update the plugin and the scheduler separately, so keep working with the oldest version the README lists.

## Checking your work

```bash
npm ci
npm run build
npm run lint
npm test
```

CI also typechecks against Homebridge 1, because the installed one is 2 and both are supported.

- **`@types/node` stays on the lowest Node major in `engines`,** so newer APIs fail to compile. Raise them together.
- **Dependabot's patch and minor updates merge themselves** once a month, and security fixes right away. New major
  versions are taken by hand during maintenance.
- **A plugin must never crash Homebridge,** which runs people's other accessories. Catch and log errors.
- **Never log a secret,** except the generated push secret, which is shown once.
- `PLATFORM_NAME` must match `pluginAlias` in `config.schema.json`, and new settings go in that schema and the README.

## Releasing

Merging doesn't publish. Bump `version` in `package.json` and `package-lock.json`, merge, then publish a GitHub Release
tagged `v<version>`. That publishes to npm, and fails if the tag and version differ. Only do it when asked.
