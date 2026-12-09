"""Generate the Northwind -> Multiverse pipeline SQL (Databricks SQL).

Writes pipelines/northwind/build.sql, which builds in Unity Catalog:
  workspace.northwind.mv_churn_rates  measured 6-month return rates per bucket (the churn model)
  workspace.northwind.mv_backtest     out-of-time check of the same model
  workspace.northwind.mv_customers    one row per customer: lifecycle, churn risk, value, persona
  workspace.northwind.mv_facts        grounding facts used by the simulation (ads, email, rates)

Churn model: a customer is "lapsed" after 180 days without an order. For every
customer we look at their state at a snapshot date (segment, recency bucket,
recent email engagement) and measure whether they ordered in the next 180 days.
Those measured rates, shrunk toward the segment average when a bucket is small,
become each customer's churn risk (if active) or return rate (if lapsed) today.

Usage: python pipelines/northwind/build.py   (then run build.sql on a SQL warehouse)
"""
from pathlib import Path

NW = "workspace.northwind"
TODAY = "2026-12-09"       # day after the last order in the dataset
SNAP = "2026-06-12"        # TODAY - 180 days: train the model here
SNAP0 = "2025-12-14"       # SNAP - 180 days: backtest training snapshot
HORIZON = 180
SHRINK = 20                # pseudo-count pulling small buckets toward the segment rate


def features(as_of: str, with_engagement: bool = True) -> str:
    """Per-customer state as of a date (customers with an order before it)."""
    eng = (
        f"""LEFT JOIN (
          SELECT DISTINCT LEAD_ID FROM {NW}.marketing_message_facts
          WHERE (IS_CLICKED OR IS_HUMAN_OPEN)
            AND SENT_AT >= timestamp'{as_of}' - INTERVAL 90 DAYS AND SENT_AT < timestamp'{as_of}'
        ) e ON e.LEAD_ID = f.LEAD_ID"""
        if with_engagement
        else "LEFT JOIN (SELECT CAST(NULL AS STRING) AS LEAD_ID) e ON false"
    )
    return f"""
      SELECT f.*,
        e.LEAD_ID IS NOT NULL AS engaged,
        CASE WHEN f.recency_days <= 180 THEN 'active' ELSE 'lapsed' END AS status,
        CASE WHEN f.is_sub THEN 'Subscriber' WHEN f.tenure_days <= 90 THEN 'New'
             WHEN f.orders_n >= 2 THEN 'Repeat' ELSE 'One-time' END AS segment,
        CASE WHEN f.recency_days <= 60 THEN '0-60' WHEN f.recency_days <= 120 THEN '61-120'
             WHEN f.recency_days <= 180 THEN '121-180' WHEN f.recency_days <= 365 THEN '181-365'
             ELSE '365+' END AS rec_bucket
      FROM (
        SELECT o.LEAD_ID, count(*) AS orders_n, min(o.ORDER_CREATED_AT) AS first_order,
          max(o.ORDER_CREATED_AT) AS last_order, sum(o.GROSS_SALES) AS total_sales,
          max(CAST(coalesce(d.IS_SUBSCRIPTION, false) AS INT)) = 1 AS is_sub,
          datediff(DAY, max(o.ORDER_CREATED_AT), timestamp'{as_of}') AS recency_days,
          datediff(DAY, min(o.ORDER_CREATED_AT), timestamp'{as_of}') AS tenure_days
        FROM {NW}.order_facts o LEFT JOIN {NW}.dim_orders d USING (ORDER_ID)
        WHERE o.ORDER_CREATED_AT < timestamp'{as_of}'
        GROUP BY o.LEAD_ID
      ) f
      {eng}"""


def labelled(as_of: str, with_engagement: bool = True) -> str:
    """Features plus the outcome: did they order in the next HORIZON days?"""
    return f"""
      SELECT x.*, CASE WHEN r.LEAD_ID IS NOT NULL THEN 1 ELSE 0 END AS returned
      FROM ({features(as_of, with_engagement)}) x
      LEFT JOIN (
        SELECT DISTINCT LEAD_ID FROM {NW}.order_facts
        WHERE ORDER_CREATED_AT >= timestamp'{as_of}'
          AND ORDER_CREATED_AT < timestamp'{as_of}' + INTERVAL {HORIZON} DAYS
      ) r ON r.LEAD_ID = x.LEAD_ID"""


def rates(as_of: str, with_engagement: bool = True) -> str:
    return f"""
      WITH x AS ({labelled(as_of, with_engagement)}),
      seg AS (SELECT status, segment, avg(returned) AS p_seg, count(*) AS n_seg FROM x GROUP BY ALL)
      SELECT x.status, x.segment, x.rec_bucket, x.engaged, count(*) AS n, sum(x.returned) AS returned,
        first(s.p_seg) AS p_segment,
        (sum(x.returned) + {SHRINK} * first(s.p_seg)) / (count(*) + {SHRINK}) AS p_return
      FROM x JOIN seg s USING (status, segment)
      GROUP BY ALL"""


def score(feats_sql: str, rates_table_sql: str) -> str:
    """Attach p_return to each customer: exact bucket, else segment rate, else status rate."""
    return f"""
      SELECT f.*, coalesce(r.p_return, s.p_seg, st.p_status) AS p_return
      FROM ({feats_sql}) f
      LEFT JOIN ({rates_table_sql}) r
        ON r.status = f.status AND r.segment = f.segment AND r.rec_bucket = f.rec_bucket AND r.engaged = f.engaged
      LEFT JOIN (SELECT status, segment, sum(returned) / sum(n) AS p_seg FROM ({rates_table_sql}) GROUP BY ALL) s
        ON s.status = f.status AND s.segment = f.segment
      LEFT JOIN (SELECT status, sum(returned) / sum(n) AS p_status FROM ({rates_table_sql}) GROUP BY ALL) st
        ON st.status = f.status"""


STATEMENTS = [
    # 1. The churn model: measured return rates per bucket at SNAP.
    f"CREATE OR REPLACE TABLE {NW}.mv_churn_rates AS {rates(SNAP)}",

    # 2. Out-of-time backtest: learn at SNAP0 (no email data then), predict SNAP's outcomes.
    f"""CREATE OR REPLACE TABLE {NW}.mv_backtest AS
      WITH scored AS ({score(labelled(SNAP, False), rates(SNAP0, False))}),
      r AS (
        SELECT status, p_return, returned,
          -- average rank, so tied scores count as half-wins
          rank() OVER (PARTITION BY status ORDER BY p_return)
            + (count(*) OVER (PARTITION BY status, p_return) - 1) / 2.0 AS rk
        FROM scored
      )
      SELECT status, count(*) AS n, round(avg(p_return), 4) AS predicted_return, round(avg(returned), 4) AS actual_return,
        round((sum(CASE WHEN returned = 1 THEN rk END) - sum(returned) * (sum(returned) + 1) / 2)
              / (sum(returned) * (count(*) - sum(returned))), 3) AS auc_within_status
      FROM r
      GROUP BY status""",

    # 3. One row per customer, as of TODAY.
    f"""CREATE OR REPLACE TABLE {NW}.mv_customers AS
      WITH s AS ({score(features(TODAY), f'SELECT * FROM {NW}.mv_churn_rates')}),
      interests AS (
        SELECT LEAD_ID, concat_ws(', ', slice(array_sort(collect_set(label)), 1, 3)) AS interests
        FROM (
          SELECT LEAD_ID, CASE SIGNAL_KEY
            WHEN 'fitness' THEN 'fitness' WHEN 'healthy_living' THEN 'healthy living' WHEN 'outdoors' THEN 'outdoors'
            WHEN 'books' THEN 'books' WHEN 'pet_owner' THEN 'pets' WHEN 'home_decor' THEN 'home decor'
            WHEN 'music' THEN 'music' WHEN 'charity_interest' THEN 'charity' WHEN 'travel_vacation' THEN 'travel'
            WHEN 'sports_general_interest_exp' THEN 'sports' WHEN 'fishing' THEN 'fishing' END AS label
          FROM {NW}.lead_affinity_signals WHERE VALUE
        ) WHERE label IS NOT NULL GROUP BY LEAD_ID
      ),
      first_orders AS (
        SELECT LEAD_ID, ORDER_ID, CHANNEL_NAME, SOURCE_NAME FROM (
          SELECT o.LEAD_ID, o.ORDER_ID, d.CHANNEL_NAME, d.SOURCE_NAME,
            row_number() OVER (PARTITION BY o.LEAD_ID ORDER BY o.ORDER_CREATED_AT) AS rn
          FROM {NW}.order_facts o LEFT JOIN {NW}.dim_orders d USING (ORDER_ID)
        ) WHERE rn = 1
      ),
      first_touch AS (
        SELECT ORDER_ID, max_by(CHANNEL, CONTRIBUTION) AS channel FROM {NW}.attribution_facts GROUP BY ORDER_ID
      )
      SELECT
        CAST(row_number() OVER (ORDER BY s.LEAD_ID) AS INT) AS id,
        s.LEAD_ID AS lead_id,
        coalesce(nullif(concat_ws(' ', coalesce(p.FIRST_NAME, m.FIRST_NAME), left(coalesce(p.LAST_NAME, m.LAST_NAME), 1)), ''),
                 concat('Customer ', s.LEAD_ID)) AS name,
        CAST(le.AGE AS INT) AS age,
        CASE le.GENDER WHEN 'M' THEN 'male' WHEN 'F' THEN 'female' END AS gender,
        coalesce(p.STATE, m.REGION) AS state,
        nullif(le.ESTIMATED_INCOME_RANGE, '') AS income_band,
        CASE le.HOME_OWNERSHIP_STATUS WHEN 'Home Owner' THEN 'homeowner' WHEN 'Renter' THEN 'renter' END AS home,
        le.CURRENT_JOB_TITLE AS job_title,
        i.interests,
        s.segment, s.status, s.status = 'lapsed' AS churned, s.is_sub AS is_subscriber,
        s.orders_n AS orders, CAST(s.recency_days AS INT) AS days_since_order, CAST(s.tenure_days AS INT) AS days_since_first_order, s.rec_bucket, s.engaged AS email_engaged,
        coalesce(m.EMAIL_CAN_RECEIVE, false) AS email_ok,
        CASE
          WHEN ft.channel IN ('paid_social', 'paid_search', 'shopping') THEN 'paid ads'
          WHEN fo.CHANNEL_NAME = 'TikTok' THEN 'TikTok Shop'
          WHEN fo.SOURCE_NAME LIKE 'subscription%' THEN 'subscription'
          WHEN ft.channel = 'email' THEN 'email'
          WHEN ft.channel IN ('organic_search', 'organic_social') THEN 'organic'
          WHEN ft.channel = 'direct' THEN 'direct'
          ELSE 'other' END AS acq_channel,
        round(s.total_sales, 2) AS total_sales,
        round(s.total_sales / greatest(s.tenure_days / 30.4, 6), 2) AS monthly_value,
        CASE WHEN le.ESTIMATED_INCOME_RANGE = '<$100K' THEN 1.3
             WHEN le.ESTIMATED_INCOME_RANGE = '$101K - $250K' THEN 1.0
             WHEN le.ESTIMATED_INCOME_RANGE IN ('$251K - $500K', '$501K - $1M', '>$1M') THEN 0.6
             ELSE 1.0 END AS price_sensitivity,
        CASE WHEN s.status = 'active' THEN round(1 - s.p_return, 4) END AS churn_risk,
        CASE WHEN s.status = 'lapsed' THEN round(s.p_return, 4) END AS return_rate
      FROM s
      LEFT JOIN {NW}.dim_people p ON p.LEAD_ID = s.LEAD_ID
      LEFT JOIN {NW}.dim_marketing_contacts m ON m.LEAD_ID = s.LEAD_ID
      LEFT JOIN {NW}.leads_enriched le ON le.LEAD_ID = s.LEAD_ID
      LEFT JOIN interests i ON i.LEAD_ID = s.LEAD_ID
      LEFT JOIN first_orders fo ON fo.LEAD_ID = s.LEAD_ID
      LEFT JOIN first_touch ft ON ft.ORDER_ID = fo.ORDER_ID""",

    # 4. Grounding facts the simulation reads (key -> value, with label and source).
    f"""CREATE OR REPLACE TABLE {NW}.mv_facts AS
      WITH c AS (SELECT * FROM {NW}.mv_customers),
      ads AS (
        SELECT lower(PLATFORM) AS platform, sum(SPEND) AS spend, sum(CONVERSION_VALUE) / nullif(sum(SPEND), 0) AS roas
        FROM {NW}.ad_performance
        WHERE DATE >= date'{TODAY}' - INTERVAL {HORIZON} DAYS AND DATE < date'{TODAY}'
        GROUP BY 1
      ),
      new_c AS (SELECT * FROM c WHERE days_since_first_order <= {HORIZON})
      SELECT * FROM VALUES ('as_of', 0.0, '{TODAY}', 'Snapshot date for today''s customers'), ('horizon_days', {HORIZON}.0, '', 'Simulation horizon') AS t(key, value, text, label)
      UNION ALL SELECT 'new_customers_6mo', count(*), '', 'New customers in the last 6 months (first order)' FROM new_c
      UNION ALL SELECT 'new_customer_monthly_value', avg(monthly_value), '', 'Average monthly value of a new customer' FROM new_c
      UNION ALL SELECT 'paid_share_new', avg(CASE WHEN acq_channel = 'paid ads' THEN 1.0 ELSE 0.0 END), '', 'Share of new customers whose first order came from paid ads' FROM new_c
      UNION ALL SELECT concat('ad_spend_6mo_', platform), spend, '', concat(platform, ' ad spend, last 6 months') FROM ads
      UNION ALL SELECT concat('roas_', platform), roas, '', concat(platform, ' platform-reported ROAS, last 6 months') FROM ads
      UNION ALL SELECT 'churn_subscriber', avg(churn_risk), '', 'Average 6-month churn risk, active subscribers' FROM c WHERE status = 'active' AND is_subscriber
      UNION ALL SELECT 'churn_non_subscriber', avg(churn_risk), '', 'Average 6-month churn risk, active non-subscribers' FROM c WHERE status = 'active' AND NOT is_subscriber
      UNION ALL SELECT 'return_engaged', avg(return_rate), '', 'Return rate, lapsed customers who opened or clicked email in the last 90 days' FROM c WHERE status = 'lapsed' AND email_engaged
      UNION ALL SELECT 'return_not_engaged', avg(return_rate), '', 'Return rate, lapsed customers with no recent email engagement' FROM c WHERE status = 'lapsed' AND NOT email_engaged
      UNION ALL SELECT 'email_click_rate', avg(CAST(IS_CLICKED AS INT)), '', 'Email click rate (delivered)' FROM {NW}.marketing_message_facts WHERE IS_DELIVERED
      UNION ALL SELECT 'email_human_open_rate', avg(CAST(IS_HUMAN_OPEN AS INT)), '', 'Email open rate, human opens only (delivered)' FROM {NW}.marketing_message_facts WHERE IS_DELIVERED
      UNION ALL SELECT concat('backtest_auc_', status), auc_within_status, '', concat('Out-of-time backtest AUC, ', status, ' customers') FROM {NW}.mv_backtest
      UNION ALL SELECT concat('backtest_predicted_', status), predicted_return, '', concat('Backtest predicted return rate, ', status) FROM {NW}.mv_backtest
      UNION ALL SELECT concat('backtest_actual_', status), actual_return, '', concat('Backtest actual return rate, ', status) FROM {NW}.mv_backtest""",
]

if __name__ == "__main__":
    out = Path(__file__).with_name("build.sql")
    header = "-- Generated by build.py. Run on a Databricks SQL warehouse, statements in order.\n"
    out.write_text(header + "\n;\n".join(s.strip() for s in STATEMENTS) + "\n;\n", encoding="utf-8")
    print(f"wrote {out} ({len(STATEMENTS)} statements)")
