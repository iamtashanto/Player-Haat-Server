# Website traffic in the admin dashboard

1. Enable the Google Analytics Data API in the service account's Google Cloud project.
2. Grant that service account Viewer access on the GA4 property used by the public PlayerHaat website.
3. Set `GA4_PROPERTY_ID` (the numeric property ID), `GA4_CLIENT_EMAIL`, and `GA4_PRIVATE_KEY` in the server's secret configuration, then restart the API. The private key can use escaped newlines.
4. Open **Website traffic** in the admin dashboard. Reports are cached for five minutes. Metrics include consented events from the property's tracked public pages. Google reports estimated region and city, with geographic coverage varying by visitor.

If Google reporting fails, check that the service account has property access and that its Google Cloud project has the Data API enabled. Keep the private key in server secrets.
