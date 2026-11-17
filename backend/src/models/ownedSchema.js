import mongoose from 'mongoose';

const { Schema } = mongoose;
export const objectId = { type: Schema.Types.ObjectId, required: true };

export function ownedSchema(fields, options = {}) {
  const schema = new Schema({
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    ...fields,
  }, { timestamps: true, ...options });
  const index = fields.status
    ? { userId: 1, status: 1, createdAt: -1 }
    : { userId: 1, createdAt: -1 };
  schema.index(index);
  return schema;
}
