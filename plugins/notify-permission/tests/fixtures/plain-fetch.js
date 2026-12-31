// Posts to CCH_SLA_WEBHOOK with nothing but fetch. Where this request goes is where Node
// sends a request under the settings it was started with.
fetch(process.env.CCH_SLA_WEBHOOK, { method: 'POST', body: '{}' }).then(() => {}, () => {}).then(() => process.exit(0));
