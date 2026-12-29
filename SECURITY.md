# Security policy

Please report issues that could expose test data, execute unintended code
or compromise the distributed package. Check the [current npm release](https://www.npmjs.com/package/stateprint)
and mention the exact version or commit you tested.

## Report a vulnerability

[Report a vulnerability privately](https://github.com/kyungseopk1m/stateprint/security/advisories/new)
through GitHub. Sign in to use the form. Keep sensitive details out of
public issues and pull requests.

Share reproduction steps and the impact privately using fabricated data.
Leave out credentials, cookies, traces, real record IDs and private URLs.

## Using Stateprint safely

Run actions against isolated test data. Stateprint performs the write you
supply and cannot undo it. A failed assertion can leave a change in place.

Treat test reports as potentially sensitive. Labels, field names and record
IDs can appear in errors. Exceptions from callbacks pass through unchanged
and can contain values from your server. Review logs before sharing them.

Use synthetic values with `record` and `explore`. A generated test can contain
the editor URL, original inputs and replacement values. Keep browser storage
state, traces and unreviewed specs private. See the [replay summary](docs/record.md#share-a-replay-result)
for a report that omits field values.
