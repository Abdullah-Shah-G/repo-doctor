const { Client } = require("pg");

const client = new Client({ connectionString: process.env.DATABASE_URL });

async function getUser(id) {
  const result = await client.query(`SELECT * FROM users WHERE id = '${id}'`);
  return result.rows[0];
}

module.exports = { getUser };
