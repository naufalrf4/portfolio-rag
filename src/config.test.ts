import { expect, test } from "bun:test";

test.each([
  ["", "", "development", false],
  ["", "production", "production", true],
  ["production", "test", "production", true],
  ["development", "production", "development", false],
] as const)("APP_ENV=%s takes precedence over NODE_ENV=%s", (app, node, expected, production) => {
  const result = Bun.spawnSync({
    cmd: [process.execPath, "--no-env-file", "-e",
      'import { config } from "./config"; console.log(JSON.stringify([config.appEnv, config.isProduction]))'],
    cwd: import.meta.dir,
    env: { APP_ENV: app, NODE_ENV: node },
  });
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout.toString())).toEqual([expected, production]);
});
