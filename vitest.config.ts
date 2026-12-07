import { defineConfig } from "vitest/config";
import { workspaceProjects } from "./vitest.shared.js";

export default defineConfig({ test: { maxWorkers: 4, projects: workspaceProjects(import.meta.dirname) } });
