import { defineConfig, globalIgnores } from "eslint/config";
import obsidianmd from "eslint-plugin-obsidianmd";

export default defineConfig([
  globalIgnores(["node_modules", "dist", "main.js", "esbuild.config.mjs", "site", "tests/obsidian-mock.mjs"]),
  ...obsidianmd.configs.recommendedWithLocalesEn,
  {
    languageOptions: {
      parserOptions: {
        projectService: {
          allowDefaultProject: ["eslint.config.*"]
        }
      }
    },
    rules: {
      // Plugin targets minAppVersion 1.5.0; getSettingDefinitions() was added in 1.13.0
      "obsidianmd/settings-tab/prefer-setting-definitions": "off"
    }
  }
]);
