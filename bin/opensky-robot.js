#!/usr/bin/env node
const { main } = require("../app/robot/cli");

// Exit explicitly: a socket to the model provider may outlive the session.
main().then((code) => process.stdout.write("", () => process.exit(code)));
