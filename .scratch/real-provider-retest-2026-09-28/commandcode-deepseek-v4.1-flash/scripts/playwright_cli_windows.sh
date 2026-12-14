#!/usr/bin/env bash
exec '/mnt/c/Program Files/nodejs/node.exe' 'C:\Program Files\nodejs\node_modules\npm\bin\npx-cli.js' --yes --package @playwright/cli playwright-cli "$@"
