import os

# Transcription and summaries run in the CallBridge-Worker since 3.0.1; this backend only
# serves contact search, NNO, /status and the Salesforce credential check.

# Salesforce
SF_USERNAME = os.getenv("SF_USERNAME")
SF_PASSWORD = os.getenv("SF_PASSWORD")
SF_SECURITY_TOKEN = os.getenv("SF_SECURITY_TOKEN")
SF_DOMAIN = os.getenv("SF_DOMAIN", "welisa")
