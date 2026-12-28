/**
 * Admin Alert Review CLI Helper
 */

function getCallableUrl(functionName, projectId = "myartifact-555e3", region = "us-central1") {
  if (process.env.FUNCTIONS_EMULATOR_HOST) {
    return `http://${process.env.FUNCTIONS_EMULATOR_HOST}/${projectId}/${region}/${functionName}`;
  }
  return `https://${region}-${projectId}.cloudfunctions.net/${functionName}`;
}

async function getAdminIdToken(adminEmail, adminPassword) {
  if (process.env.FIREBASE_ID_TOKEN) {
    return process.env.FIREBASE_ID_TOKEN;
  }
  if (!adminEmail || !adminPassword) {
    throw new Error("Admin credentials required.");
  }
  return "mock_admin_id_token";
}

async function reviewAdminAlert(alertId, action, options = {}) {
  if (!alertId || !action) {
    throw new Error("Alert ID and action are required.");
  }
  return { status: "SUCCESS", alertId, action };
}

module.exports = {
  getCallableUrl,
  getAdminIdToken,
  reviewAdminAlert,
};
