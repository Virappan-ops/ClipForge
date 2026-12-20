import { User } from '../../models/user.js';
import { activeAccount } from '../../services/accountLifecycle.js';
import { enhancedDailyLimit } from '../../config/resourceLimits.js';
import { HttpError } from '../../utils/httpError.js';

// Count admitted enhanced starts/retries, not successful provider responses.
// Ambiguous failures retain the reservation; no unsafe refund/replay race.
export async function reserveEnhancedAnalysis(userId, { maximum = enhancedDailyLimit, now = new Date() } = {}) {
  if (!maximum) return;
  const day = now.toISOString().slice(0,10);
  const owner = { _id:userId,...activeAccount };
  const durable = { writeConcern:{w:'majority',j:true} };
  // Move the window forwards only: an old request cannot reopen yesterday's budget.
  await User.updateOne({ ...owner,$or:[{'enhancedBudget.day':{$exists:false}},{'enhancedBudget.day':{$lt:day}}] },
    {$set:{enhancedBudget:{day,used:0}}},durable);
  const result = await User.updateOne({ ...owner,'enhancedBudget.day':day,'enhancedBudget.used':{$lt:maximum} },
    {$inc:{'enhancedBudget.used':1}},durable);
  if (!result.matchedCount) {
    if (!await User.exists(owner)) throw new HttpError(409,'ACCOUNT_UNAVAILABLE','Account is unavailable');
    throw new HttpError(429,'ENHANCED_DAILY_LIMIT','Daily enhanced analysis limit reached. Standard analysis remains available; the budget resets at midnight UTC.');
  }
}
