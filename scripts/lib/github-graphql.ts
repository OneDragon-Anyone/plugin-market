/** GitHub GraphQL 请求：地址基准、鉴权与错误类型跟 REST 请求共用，见 github.ts。 */

import { API, GitHubError, token, USER_AGENT } from "./github-client";
import { requestTimeout } from "./runtime";

const GRAPHQL = (process.env.GITHUB_GRAPHQL_URL ?? `${API}/graphql`).replace(/\/+$/, "");

/** GraphQL 的错误分两种：部分字段取不到仍带 data，整条失败时 data 为 null */
interface GraphQlResult<T> {
  data: T | null;
  errors: string[];
}

export async function graphql<T>(query: string, variables: Record<string, string>): Promise<GraphQlResult<T>> {
  const bearer = token();
  const response = await fetch(GRAPHQL, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "User-Agent": USER_AGENT,
      ...(bearer ? { Authorization: `Bearer ${bearer}` } : {})
    },
    body: JSON.stringify({ query, variables }),
    signal: requestTimeout()
  });
  const text = await response.text();
  if (!response.ok) {
    throw new GitHubError(response.status, `POST graphql -> ${response.status} ${text.slice(0, 300)}`);
  }
  const payload = JSON.parse(text) as { data?: T | null; errors?: { message: string }[] };
  return { data: payload.data ?? null, errors: (payload.errors ?? []).map((error) => error.message) };
}
