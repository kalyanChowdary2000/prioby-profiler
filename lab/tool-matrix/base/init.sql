CREATE TABLE products (id int PRIMARY KEY, name text NOT NULL, price_cents int NOT NULL, stock int NOT NULL, description text NOT NULL);
INSERT INTO products
SELECT i, 'Product ' || i, 100 + (i * 37) % 9900, (i * 13) % 250, repeat('A sturdy everyday item. ', 4)
FROM generate_series(1, 2000) AS i;
