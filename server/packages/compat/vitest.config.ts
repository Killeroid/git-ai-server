import { defineConfig } from "vitest/config";
import { packageProjects } from "../../../vitest.shared.js";

export default defineConfig({ test: { maxWorkers: 4, projects: packageProjects(import.meta.dirname) } });
