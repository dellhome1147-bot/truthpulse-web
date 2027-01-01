const admin=require("firebase-admin");
const raw=process.env.FIREBASE_SERVICE_ACCOUNT;
const email=process.argv[2];
if(!raw||!email){console.error("Usage: node scripts/set-admin.js admin@example.com");process.exit(1)}
admin.initializeApp({credential:admin.credential.cert(JSON.parse(raw))});
(async()=>{const user=await admin.auth().getUserByEmail(email);await admin.auth().setCustomUserClaims(user.uid,{...(user.customClaims||{}),admin:true});console.log("Admin claim assigned to "+user.email+". Sign out and sign in again.");})().catch(e=>{console.error(e);process.exit(1)});
