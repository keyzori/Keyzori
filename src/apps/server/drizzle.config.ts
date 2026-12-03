import { defineConfig } from "drizzle-kit";

export default defineConfig({
	dialect: "postgresql",
	schema: "./src/apps/server/core/database/schema/*.ts",
	out: "./src/apps/server/core/database/migrations",
});
