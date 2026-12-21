import { diff } from 'node:util';

import { ChainMap } from '@hyperlane-xyz/sdk';
import { inCIMode, rootLogger } from '@hyperlane-xyz/utils';

import {
  AlertType,
  GRAFANA_URL,
  ProvisionedAlertRule,
  WalletName,
  alertConfigMapping,
  walletNameQueryFormat,
} from '../../config/funding/grafanaAlerts.js';
import { fetchGCPSecret } from '../../utils/gcloud.js';

export const logger = rootLogger.child({ module: 'grafana' });

// Grafana's expression stages can also contain an expr field left by older
// writers. Only the Prometheus stage owns the wallet balance query.
function balanceQuery(rule: ProvisionedAlertRule) {
  const sources = rule.data.filter(
    (stage) => stage.datasourceUid !== '__expr__',
  );
  if (
    sources.length !== 1 ||
    !sources[0].model.expr?.includes('hyperlane_wallet_balance')
  ) {
    throw new Error(`Expected one wallet balance query for ${rule.uid}`);
  }
  return sources[0];
}

export function withBalanceQuery(
  rule: ProvisionedAlertRule,
  query: string,
): ProvisionedAlertRule {
  const source = balanceQuery(rule);
  return {
    ...rule,
    data: rule.data.map((stage) =>
      stage === source
        ? { ...stage, model: { ...stage.model, expr: query } }
        : stage,
    ),
  };
}

export function balanceQueryDiff(current: string, proposed: string): string {
  return diff(current.split('\n'), proposed.split('\n'))
    .filter(([op]) => op !== 0)
    .map(([op, line]) => `${op === 1 ? '-' : '+'} ${line}`)
    .join('\n');
}

export async function fetchGrafanaAlert(alertType: AlertType, saToken: string) {
  const response = await fetch(
    `${GRAFANA_URL}/api/v1/provisioning/alert-rules/${alertConfigMapping[alertType].grafanaAlertId}`,
    {
      headers: {
        Authorization: `Bearer ${saToken}`,
        'Content-Type': 'application/json',
      },
    },
  );

  if (!response.ok) {
    throw new Error(`HTTP error! status: ${response.status}`);
  }

  const data = (await response.json()) as ProvisionedAlertRule;

  const queries = [balanceQuery(data).model.expr];

  return {
    title: data.title,
    queries,
    rawData: data,
  };
}

export async function exportGrafanaAlert(
  alertType: AlertType,
  saToken: string,
  format: string = 'json',
) {
  const response = await fetch(
    `${GRAFANA_URL}/api/v1/provisioning/alert-rules/${alertConfigMapping[alertType].grafanaAlertId}/export?format=${format}`,
    {
      headers: {
        Authorization: `Bearer ${saToken}`,
        'Content-Type': 'application/json',
      },
    },
  );

  if (!response.ok) {
    throw new Error(`HTTP error! status: ${response.status}`);
  }

  return response;
}

export async function fetchGrafanaServiceAccountToken(): Promise<string> {
  let saToken: string | undefined;

  if (inCIMode()) {
    saToken = process.env.GRAFANA_SERVICE_ACCOUNT_TOKEN;
    if (!saToken) {
      throw new Error(
        'GRAFANA_SERVICE_ACCOUNT_TOKEN is not set in CI environment',
      );
    }
    return saToken;
  }

  try {
    saToken = (await fetchGCPSecret(
      'grafana-balance-alert-thresholds-token',
      false,
    )) as string;
  } catch (error) {
    logger.error(
      'Error fetching grafana service account token from GCP secrets:',
      error,
    );
    throw error;
  }

  return saToken;
}

export async function updateGrafanaAlert(
  alertUid: string,
  existingAlert: ProvisionedAlertRule,
  newQuery: string,
  saToken: string,
) {
  const updatedRule = withBalanceQuery(existingAlert, newQuery);

  const response = await fetch(
    `${GRAFANA_URL}/api/v1/provisioning/alert-rules/${alertUid}`,
    {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${saToken}`,
        'Content-Type': 'application/json',
        'X-Disable-Provenance': 'true',
      },
      body: JSON.stringify(updatedRule),
    },
  );

  if (!response.ok) {
    const errorData = await response.json();
    throw new Error(
      `Failed to update alert: ${response.status} ${JSON.stringify(errorData)}`,
    );
  }

  return response.json();
}

// The threshold parser only recognizes canonical label ordering. Keep the
// deployed mainnet block byte-for-byte, including unknown or reordered clauses.
export function regenerateBalanceTemplate(
  alertType: AlertType,
  existingQuery: string,
): string {
  const { header, footer } = alertConfigMapping[alertType].queryTemplate;
  const mainnets = '\n    # Mainnets\n';
  const boundary = '\n\n' + footer.split('\n', 1)[0] + '\n';
  const start = existingQuery.indexOf(mainnets);
  const end = existingQuery.indexOf(boundary);
  if (
    start < 0 ||
    end <= start + mainnets.length ||
    start !== existingQuery.lastIndexOf(mainnets) ||
    end !== existingQuery.lastIndexOf(boundary)
  ) {
    throw new Error(
      `Cannot uniquely identify deployed mainnet clauses for ${alertType}`,
    );
  }
  const deployed = existingQuery.slice(start + mainnets.length, end);
  return `${header}\n${deployed}\n\n${footer}\n)`;
}

export function generateQuery(
  alertType: AlertType,
  thresholds: ChainMap<number>,
): string {
  const config = alertConfigMapping[alertType];
  const walletQueryName = walletNameQueryFormat[config.walletName];

  // TODO: abstract away special handling for relayer queries that need hyperlane_context
  const needsHyperlaneContext = config.walletName === WalletName.Relayer;

  const queryFragments = Object.entries(thresholds).map(
    ([chain, minBalance]) => {
      const labels = [`wallet_name="${walletQueryName}"`, `chain="${chain}"`];
      if (needsHyperlaneContext) {
        labels.push('hyperlane_context="hyperlane"');
      }
      return `last_over_time(hyperlane_wallet_balance{${labels.join(
        ', ',
      )}}[1d]) - ${minBalance.toString()} or`;
    },
  );

  return `${config.queryTemplate.header}
    ${queryFragments.join('\n    ')}

${config.queryTemplate.footer}
)`;
}
