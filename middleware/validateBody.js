function validateBody(schema, message) {
  return (req, res, next) => {
    const result = schema.safeParse(req.body);
    if (!result.success) {
      return res.status(400).json({ message });
    }
    req.body = result.data;
    return next();
  };
}

module.exports = validateBody;
