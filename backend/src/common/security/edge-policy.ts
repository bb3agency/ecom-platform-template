export type EdgeRouteClass = 'auth' | 'checkout' | 'admin' | 'catalog' | 'webhook' | 'cart' | 'health' | 'default';

export type EdgePolicyRule = {
  className: EdgeRouteClass;
  appLimitPerMinute: number;
  edgeRatePerMinute: number;
  edgeBurst: number;
  action: 'allow' | 'challenge' | 'block';
  escalation?: {
    challengeThresholdPerMinute: number;
    temporaryBlockSeconds: number;
  };
};

/**
 * The app counts per customer, cart or session where it can. The edge (nginx) counts per address, and
 * many visitors can share one, so the shop's own calls have room there for dozens of them.
 */
export const edgePolicyRules: Record<EdgeRouteClass, EdgePolicyRule> = {
  auth: {
    className: 'auth',
    appLimitPerMinute: 12,
    edgeRatePerMinute: 20,
    edgeBurst: 8,
    action: 'challenge',
    escalation: {
      challengeThresholdPerMinute: 8,
      temporaryBlockSeconds: 900
    }
  },
  checkout: { className: 'checkout', appLimitPerMinute: 30, edgeRatePerMinute: 120, edgeBurst: 30, action: 'allow' },
  // 60/min starved the admin console: analytics/dashboard pages fire 8–12 API
  // calls each, so an admin switching sections quickly hit 429s that surfaced
  // as "Something went wrong" on every panel. 180/min still throttles abuse
  // (adminWrite derives 0.67×, opsRead 0.5×, opsCritical 0.1× — all OTP/permission-gated).
  admin: { className: 'admin', appLimitPerMinute: 180, edgeRatePerMinute: 180, edgeBurst: 40, action: 'challenge' },
  catalog: { className: 'catalog', appLimitPerMinute: 300, edgeRatePerMinute: 600, edgeBurst: 100, action: 'allow' },
  webhook: { className: 'webhook', appLimitPerMinute: 400, edgeRatePerMinute: 300, edgeBurst: 30, action: 'allow' },
  cart: { className: 'cart', appLimitPerMinute: 90, edgeRatePerMinute: 600, edgeBurst: 60, action: 'allow' },
  health: { className: 'health', appLimitPerMinute: 30, edgeRatePerMinute: 60, edgeBurst: 5, action: 'allow' },
  default: { className: 'default', appLimitPerMinute: 120, edgeRatePerMinute: 1200, edgeBurst: 100, action: 'allow' }
};

export function getEdgeRule(routeClass: EdgeRouteClass): EdgePolicyRule {
  return edgePolicyRules[routeClass];
}
