import { expect } from 'chai';

import {
  AlertType,
  type ProvisionedAlertRule,
  WalletName,
} from '../src/config/funding/grafanaAlerts.js';
import { parseBalancesPromQLQuery } from '../src/funding/alerts.js';
import {
  balanceQueryDiff,
  generateQuery,
  regenerateBalanceTemplate,
  withBalanceQuery,
} from '../src/infrastructure/monitoring/grafana.js';

describe('Wallet balance alert queries', () => {
  const deployed = { arbitrum: 0.012, solanamainnet: 12 };
  const selector =
    'last_over_time(hyperlane_wallet_balance{wallet_name="CROSS/moonpay/inventory", chain="solanamainnet", token_address="native"}[5m])';

  for (const [alert, floor] of [
    [AlertType.LowUrgencyKeyFunderBalance, 2.5],
    [AlertType.LowUrgencyEngKeyFunderBalance, 1.25],
  ] as const) {
    it(`detects a template-only change to ${alert} and preserves deployed thresholds`, () => {
      const query = generateQuery(alert, deployed);
      const clause = `    ${selector} - ${floor} or`;
      expect(
        query
          .split('\n')
          .filter((line) => line.includes('CROSS/moonpay/inventory')),
      ).to.deep.equal([clause]);
      const previous = query.replace(clause + '\n', '');
      const thresholds = parseBalancesPromQLQuery(
        previous,
        WalletName.KeyFunder,
      );
      expect(thresholds).to.deep.equal(deployed);
      expect(
        parseBalancesPromQLQuery(query, WalletName.KeyFunder),
      ).to.deep.equal(thresholds);
      const regenerated = regenerateBalanceTemplate(alert, previous);
      expect(balanceQueryDiff(previous, regenerated)).to.equal(`+ ${clause}`);
      expect(balanceQueryDiff(regenerated, previous)).to.equal(`- ${clause}`);
      expect(balanceQueryDiff(query, regenerated)).to.equal('');
    });
  }

  it('keeps a deployed selector verbatim when the threshold parser misses reordered labels', () => {
    const alert = AlertType.LowUrgencyKeyFunderBalance;
    const reordered = generateQuery(alert, deployed).replace(
      'wallet_name="key-funder", chain="arbitrum"',
      'chain="arbitrum", wallet_name="key-funder"',
    );
    const previous = reordered.replace(`    ${selector} - 2.5 or\n`, '');
    expect(
      parseBalancesPromQLQuery(previous, WalletName.KeyFunder),
    ).not.to.have.property('arbitrum');
    expect(regenerateBalanceTemplate(alert, previous)).to.equal(reordered);
    expect(() =>
      regenerateBalanceTemplate(
        alert,
        previous.replace('# Mainnets', '# Other'),
      ),
    ).to.throw('Cannot uniquely identify');
    expect(() =>
      regenerateBalanceTemplate(alert, previous + previous),
    ).to.throw('Cannot uniquely identify');
  });

  it('leaves high urgency relayer coverage unchanged', () => {
    const query = generateQuery(AlertType.HighUrgencyRelayerBalance, deployed);
    expect(query).not.to.include('CROSS/moonpay/inventory');
    expect(query).to.include('.*/ata-payer');
  });

  it('updates only the Prometheus stage, even when an expression contains stale PromQL', () => {
    const query = generateQuery(AlertType.LowUrgencyKeyFunderBalance, deployed);
    const base = { queryType: '', relativeTimeRange: { from: 60, to: 0 } };
    const model = { intervalMs: 1000, maxDataPoints: 43200, expr: query };
    const threshold = {
      ...base,
      refId: 'B',
      datasourceUid: '__expr__',
      model: { ...model, refId: 'B', expression: 'A', type: 'threshold' },
    };
    const source = {
      ...base,
      refId: 'A',
      datasourceUid: 'grafanacloud-prom',
      model: { ...model, refId: 'A' },
    };
    const rule: ProvisionedAlertRule = {
      id: 1,
      uid: 'test',
      orgID: 1,
      folderUID: 'test',
      ruleGroup: 'test',
      title: 'Low balance',
      noDataState: 'OK',
      execErrState: 'Error',
      updated: '',
      data: [threshold, source],
      condition: 'B',
      for: '1m',
      labels: { contactpoint: 'keyfunder' },
    };
    expect(withBalanceQuery(rule, 'new query')).to.deep.equal({
      ...rule,
      data: [
        threshold,
        { ...source, model: { ...source.model, expr: 'new query' } },
      ],
    });
    expect(source.model.expr).to.equal(query);
    expect(() => withBalanceQuery({ ...rule, data: [] }, 'new query')).to.throw(
      'Expected one',
    );
    expect(() =>
      withBalanceQuery(
        { ...rule, data: [...rule.data, rule.data[1]] },
        'new query',
      ),
    ).to.throw('Expected one');
  });
});
