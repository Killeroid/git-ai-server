"use client";

import { useCallback, useEffect, useState, type SyntheticEvent } from "react";
import { Button } from "@/components/Button";
import { ErrorBanner } from "@/components/ErrorBanner";
import { Field } from "@/components/Field";
import { Table } from "@/components/Table";
import { apiGet, apiSend } from "@/lib/api";
import styles from "./admin.module.css";
import { failure, useOnce } from "./common";

// ADM-004, ADM-007, D33, D53: repository aliases and production-signal configuration.
type Alias = {
  url_key: string;
  repo_id: string;
  repo_full_name: string;
  source: "fork" | "redirect" | "manual";
};
type Repo = { id: string; full_name: string };
type Provider = "github_deployments" | "release_tag" | "branch" | "api";
type Config = {
  repo_id?: string;
  repo_full_name?: string | null;
  provider: Provider;
  params: Record<string, unknown>;
};
type ProductionConfig = { default: Config | null; repos: Config[] };

const PROVIDERS: Record<Provider, string> = {
  github_deployments: "GitHub deployments",
  release_tag: "Release tag",
  branch: "Branch",
  api: "Deployments API",
};

const PROVIDER_ORDER: Provider[] = ["github_deployments", "release_tag", "branch", "api"];

const toProvider = (v: string): Provider =>
  v === "release_tag" || v === "branch" || v === "api" ? v : "github_deployments";

function describe(c: Config): string {
  const detail = Object.entries(c.params)
    .map(([k, v]) => `${k}: ${String(v)}`)
    .join(", ");
  return detail === "" ? PROVIDERS[c.provider] : `${PROVIDERS[c.provider]} (${detail})`;
}

function Aliases({ repos, onError }: { repos: Repo[]; onError: (m: string) => void }) {
  const [items, setItems] = useState<Alias[] | null>(null);
  const [url, setUrl] = useState("");
  const [repoId, setRepoId] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const once = useOnce();

  const load = useCallback(async () => {
    try {
      setItems((await apiGet<{ items: Alias[] }>("/v1/admin/repo-aliases")).items);
    } catch (e) {
      onError(failure(e));
    }
  }, [onError]);

  useEffect(() => {
    void load();
  }, [load]);

  const add = (e: SyntheticEvent) => {
    e.preventDefault();
    setNotice(null);
    if (url.trim() === "" || repoId === "") {
      onError("Enter the alias URL and choose a repository.");
      return;
    }
    once.run(async () => {
      try {
        await apiSend("POST", "/v1/admin/repo-aliases", { url: url.trim(), repo_id: repoId });
        setUrl("");
        setNotice("Alias added.");
        await load();
      } catch (err) {
        onError(failure(err));
      }
    });
  };

  const remove = (a: Alias) => {
    setNotice(null);
    once.run(async () => {
      try {
        await apiSend("DELETE", `/v1/admin/repo-aliases/${encodeURIComponent(a.url_key)}`);
        setNotice("Alias removed.");
        await load();
      } catch (err) {
        onError(failure(err));
      }
    });
  };

  return (
    <section>
      <h2>Repository aliases</h2>
      <p>
        An alias makes events that name another URL (a fork, a renamed repository) count for a repository.
        Aliases added here are never overwritten by the repository sync.
      </p>
      {notice === null ? null : <p role="status">{notice}</p>}
      {items === null ? (
        <p aria-busy="true">Loading…</p>
      ) : items.length === 0 ? (
        <p>No aliases.</p>
      ) : (
        <Table caption="Repository aliases" head={["URL key", "Repository", "Source", ""]}>
          {items.map((a) => (
            <tr key={a.url_key}>
              <td className={styles.mono}>{a.url_key}</td>
              <td>{a.repo_full_name}</td>
              <td>{a.source}</td>
              <td>
                {a.source === "manual" ? (
                  <Button variant="secondary" disabled={once.busy} onClick={() => remove(a)}>
                    Remove {a.url_key}
                  </Button>
                ) : null}
              </td>
            </tr>
          ))}
        </Table>
      )}
      <form onSubmit={add} className={styles.form}>
        <Field label="Alias URL" value={url} onChange={(e) => setUrl(e.target.value)} autoComplete="off" />
        <label htmlFor="alias-repo">Repository</label>
        <select
          id="alias-repo"
          className={styles.select}
          value={repoId}
          onChange={(e) => setRepoId(e.target.value)}
        >
          <option value="">Choose a repository</option>
          {repos.map((r) => (
            <option key={r.id} value={r.id}>
              {r.full_name}
            </option>
          ))}
        </select>
        <div className={styles.actions}>
          <Button type="submit" disabled={once.busy}>
            Add alias
          </Button>
        </div>
      </form>
    </section>
  );
}

function Production({ repos, onError }: { repos: Repo[]; onError: (m: string) => void }) {
  const [config, setConfig] = useState<ProductionConfig | null>(null);
  const [repoId, setRepoId] = useState("");
  const [provider, setProvider] = useState<Provider>("github_deployments");
  const [tagPattern, setTagPattern] = useState("");
  const [branch, setBranch] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const once = useOnce();

  const load = useCallback(async () => {
    try {
      setConfig(await apiGet<ProductionConfig>("/v1/admin/production-config"));
    } catch (e) {
      onError(failure(e));
    }
  }, [onError]);

  useEffect(() => {
    void load();
  }, [load]);

  const save = (e: SyntheticEvent) => {
    e.preventDefault();
    setNotice(null);
    const params =
      provider === "release_tag"
        ? { tag_pattern: tagPattern.trim() }
        : provider === "branch"
          ? { branch: branch.trim() }
          : {};
    once.run(async () => {
      try {
        await apiSend("PUT", "/v1/admin/production-config", {
          repo_id: repoId === "" ? null : repoId,
          provider,
          params,
        });
        setNotice("Production signal saved.");
        await load();
      } catch (err) {
        onError(failure(err));
      }
    });
  };

  return (
    <section>
      <h2>Production signal</h2>
      <p>
        How a deployment to production is recognised: the organisation default, and per-repository overrides.
        Without a row, GitHub deployments are used.
      </p>
      {notice === null ? null : <p role="status">{notice}</p>}
      {config === null ? (
        <p aria-busy="true">Loading…</p>
      ) : (
        <Table caption="Production signal configuration" head={["Applies to", "Provider"]}>
          <tr>
            <td>Organisation default</td>
            <td>{config.default === null ? "GitHub deployments (not set)" : describe(config.default)}</td>
          </tr>
          {config.repos.map((c) => (
            <tr key={c.repo_id}>
              <td>{c.repo_full_name ?? c.repo_id}</td>
              <td>{describe(c)}</td>
            </tr>
          ))}
        </Table>
      )}
      <form onSubmit={save} className={styles.form}>
        <label htmlFor="prod-repo">Applies to</label>
        <select
          id="prod-repo"
          className={styles.select}
          value={repoId}
          onChange={(e) => setRepoId(e.target.value)}
        >
          <option value="">Organisation default</option>
          {repos.map((r) => (
            <option key={r.id} value={r.id}>
              {r.full_name}
            </option>
          ))}
        </select>
        <label htmlFor="prod-provider">Provider</label>
        <select
          id="prod-provider"
          className={styles.select}
          value={provider}
          onChange={(e) => setProvider(toProvider(e.target.value))}
        >
          {PROVIDER_ORDER.map((p) => (
            <option key={p} value={p}>
              {PROVIDERS[p]}
            </option>
          ))}
        </select>
        {provider === "release_tag" ? (
          <Field
            label="Tag pattern"
            hint="For example v* (* and ? only)"
            value={tagPattern}
            onChange={(e) => setTagPattern(e.target.value)}
            autoComplete="off"
          />
        ) : null}
        {provider === "branch" ? (
          <Field
            label="Branch"
            hint="A push to this branch is a production release"
            value={branch}
            onChange={(e) => setBranch(e.target.value)}
            autoComplete="off"
          />
        ) : null}
        <div className={styles.actions}>
          <Button type="submit" disabled={once.busy}>
            Save production signal
          </Button>
        </div>
      </form>
    </section>
  );
}

export function Repos() {
  const [repos, setRepos] = useState<Repo[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    apiGet<{ repos: Repo[] }>("/v1/repos").then(
      (r) => setRepos(r.repos),
      (e: unknown) => setError(failure(e)),
    );
  }, []);

  return (
    <div>
      <h1>Repos</h1>
      {error === null ? null : <ErrorBanner>{error}</ErrorBanner>}
      <Aliases repos={repos} onError={setError} />
      <Production repos={repos} onError={setError} />
    </div>
  );
}
