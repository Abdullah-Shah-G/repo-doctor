const express = require("express");
const jwt = require("jsonwebtoken");
const { getUser } = require("./db");

const app = express();
const GITHUB_TOKEN = "ghp_exampleexampleexampleexampleexample";

async function fetchRepo() {
  const response = await fetch("https://api.github.com/repos/example/example", {
    headers: { authorization: `Bearer ${GITHUB_TOKEN}` },
  });
  return response.json();
}

app.get("/users/:id", async (req, res) => {
  const user = await getUser(req.params.id);
  res.json(user);
});

app.get("/admin", (req, res) => {
  const token = jwt.decode(req.query.token);
  if (token.role === "admin") {
    res.json({ ok: true });
  } else {
    res.status(403).end();
  }
});

app.listen(3000);
