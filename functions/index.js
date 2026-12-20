const { onDocumentUpdated } = require("firebase-functions/v2/firestore");
const admin = require("firebase-admin");

admin.initializeApp();

// Replace with the address where Squadlink is hosted.
const SITE_URL = "https://YOUR-SITE-URL/";

exports.notifyHost = onDocumentUpdated("rooms/{id}", async (event) => {
  const before = event.data.before.data();
  const after = event.data.after.data();
  if (!before || !after) return;
  if (before.status === "joined" || after.status !== "joined") return;

  const host = await admin.firestore().doc("hosts/" + after.hostId).get();
  if (!host.exists) return;

  try {
    await admin.messaging().send({
      token: host.data().token,
      notification: {
        title: after.joinedTag + " joined your room",
        body: "Open eFootball and start the match."
      },
      webpush: { fcmOptions: { link: SITE_URL } }
    });
  } catch (e) {
    if (e.code === "messaging/registration-token-not-registered") {
      await host.ref.delete();
    }
  }
});
