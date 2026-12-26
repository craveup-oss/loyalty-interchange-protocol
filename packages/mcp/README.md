# @loyalty-interchange/mcp

Model Context Protocol server for Loyalty Interchange Protocol docs and validation.

Part of the [Loyalty Interchange Protocol](https://github.com/craveup-oss/loyalty-interchange-protocol)
— an open, vendor-neutral loyalty protocol and reference platform for
restaurant, QSR, coffee, and franchise ordering systems.

## Install

```bash
npm install @loyalty-interchange/mcp
```

## Program tools

With Loyalty Interchange running, an assistant can check the live program
(`lip_workspace_status`), simulate a new one (`lip_preview_program`), and save a
draft (`lip_draft_program`). A person publishes the draft in Admin.

It connects to `http://127.0.0.1:3210` by default. Set `LIP_BASE_URL` and
`LIP_API_KEY` for another server.

## Documentation

- Docs site: https://loyalty-interchange.mintlify.app
- Source and issues: https://github.com/craveup-oss/loyalty-interchange-protocol
- npm scope: https://www.npmjs.com/org/loyalty-interchange

## License

[Apache-2.0](./LICENSE)
