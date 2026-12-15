-- Sales and restock records for Nov 16-Dec 15, 2026.
-- Continues sql-may-nov.sql (which ends Nov 15) so the daily history is continuous through Dec 15, 2026.
-- The live forecast trains on history up to yesterday (Dec 14); Dec 15 is the current day.
-- Daily sales stay below PHP 10,000 and every day's restock cost stays below that day's sales.
-- Daily restocks (IN) use the day's order-linked OUT quantities and weighted historical purchase costs.
-- Balloons and tarpaulin orders have no inventory item, so they carry no restock or OUT rows.
-- Replaces orders and restock/production/order-OUT history in this date range.
-- Active IN batches (remaining_quantity > 0) already in the range are kept untouched, so FEFO stock balances stay the same.
-- Daily profit is checked against ALL restock cost in the range, including those kept batches.
-- Kept batches labelled supplier/demo/seed are relabelled to plain 'Restock'.
-- Waste logs and stock-restoration entries for voided waste are retained.
BEGIN;
SET LOCAL TIME ZONE 'Asia/Manila';

CREATE TEMP TABLE fixture_orders (
  order_date date NOT NULL,
  order_sequence integer NOT NULL,
  order_type public.order_type NOT NULL,
  source public.order_source NOT NULL,
  product_id uuid NOT NULL,
  product_name text NOT NULL,
  quantity integer NOT NULL,
  unit_price numeric(10,2) NOT NULL,
  created_at timestamptz NOT NULL,
  special_instructions text NOT NULL DEFAULT '',
  PRIMARY KEY(order_date,order_sequence)
) ON COMMIT DROP;

INSERT INTO fixture_orders(order_date,order_sequence,order_type,source,product_id,product_name,quantity,unit_price,created_at,special_instructions) VALUES
('2026-11-16',1,'Pre-Order','online','72d14dcd-43c6-45ac-b1a9-a88dbe4a238a'::uuid,'2-Tier Chocolate Flavoured Cake',1,2800.00,'2026-11-16 11:02:00+08',''),
('2026-11-16',2,'Pre-Order','walk-in','2d7abac6-05b3-4c26-8a2c-e4b5c2e1b4b7'::uuid,'3-Tier Chocolate Flavored Cake',1,2800.00,'2026-11-16 11:48:00+08','Merry Christmas'),
('2026-11-17',1,'Pre-Order','online','4387c26b-f39f-4faa-a089-4bc199f02f05'::uuid,'1-Tier Chocolate Flavored Cake',1,1500.00,'2026-11-17 09:00:00+08',''),
('2026-11-17',2,'Pre-Order','walk-in','72d14dcd-43c6-45ac-b1a9-a88dbe4a238a'::uuid,'2-Tier Chocolate Flavoured Cake',1,2200.00,'2026-11-17 09:45:00+08',''),
('2026-11-17',3,'Buy Now','walk-in','5616bf84-5c14-4f8a-a368-1a74c6b2d531'::uuid,'3Ã—4ft Tarpaulin',1,850.00,'2026-11-17 14:13:00+08',''),
('2026-11-18',1,'Pre-Order','walk-in','72d14dcd-43c6-45ac-b1a9-a88dbe4a238a'::uuid,'2-Tier Chocolate Flavoured Cake',2,2000.00,'2026-11-18 11:27:00+08',''),
('2026-11-18',2,'Pre-Order','walk-in','4387c26b-f39f-4faa-a089-4bc199f02f05'::uuid,'1-Tier Chocolate Flavored Cake',1,1800.00,'2026-11-18 15:35:00+08',''),
('2026-11-19',1,'Pre-Order','online','2d7abac6-05b3-4c26-8a2c-e4b5c2e1b4b7'::uuid,'3-Tier Chocolate Flavored Cake',1,4000.00,'2026-11-19 13:38:00+08',''),
('2026-11-19',2,'Pre-Order','online','4387c26b-f39f-4faa-a089-4bc199f02f05'::uuid,'1-Tier Chocolate Flavored Cake',1,1800.00,'2026-11-19 14:26:00+08',''),
('2026-11-20',1,'Pre-Order','online','72d14dcd-43c6-45ac-b1a9-a88dbe4a238a'::uuid,'2-Tier Chocolate Flavoured Cake',1,2800.00,'2026-11-20 13:17:00+08',''),
('2026-11-20',2,'Pre-Order','online','72d14dcd-43c6-45ac-b1a9-a88dbe4a238a'::uuid,'2-Tier Chocolate Flavoured Cake',1,2500.00,'2026-11-20 13:25:00+08','Merry Christmas'),
('2026-11-20',3,'Pre-Order','online','2d7abac6-05b3-4c26-8a2c-e4b5c2e1b4b7'::uuid,'3-Tier Chocolate Flavored Cake',1,2800.00,'2026-11-20 17:25:00+08',''),
('2026-11-21',1,'Pre-Order','online','4387c26b-f39f-4faa-a089-4bc199f02f05'::uuid,'1-Tier Chocolate Flavored Cake',1,1500.00,'2026-11-21 11:50:00+08','Happy Birthday Papa'),
('2026-11-21',2,'Pre-Order','online','4387c26b-f39f-4faa-a089-4bc199f02f05'::uuid,'1-Tier Chocolate Flavored Cake',1,1500.00,'2026-11-21 12:11:00+08',''),
('2026-11-21',3,'Pre-Order','walk-in','4387c26b-f39f-4faa-a089-4bc199f02f05'::uuid,'1-Tier Chocolate Flavored Cake',1,1800.00,'2026-11-21 14:03:00+08',''),
('2026-11-21',4,'Pre-Order','online','72d14dcd-43c6-45ac-b1a9-a88dbe4a238a'::uuid,'2-Tier Chocolate Flavoured Cake',1,2500.00,'2026-11-21 16:01:00+08',''),
('2026-11-21',5,'Buy Now','online','5616bf84-5c14-4f8a-a368-1a74c6b2d531'::uuid,'3Ã—4ft Tarpaulin',1,550.00,'2026-11-21 17:10:00+08',''),
('2026-11-22',1,'Pre-Order','online','4387c26b-f39f-4faa-a089-4bc199f02f05'::uuid,'1-Tier Chocolate Flavored Cake',1,1800.00,'2026-11-22 09:51:00+08','Happy Birthday Mama'),
('2026-11-22',2,'Pre-Order','online','4387c26b-f39f-4faa-a089-4bc199f02f05'::uuid,'1-Tier Chocolate Flavored Cake',2,1500.00,'2026-11-22 09:53:00+08',''),
('2026-11-22',3,'Pre-Order','walk-in','72d14dcd-43c6-45ac-b1a9-a88dbe4a238a'::uuid,'2-Tier Chocolate Flavoured Cake',1,1800.00,'2026-11-22 09:56:00+08',''),
('2026-11-22',4,'Pre-Order','walk-in','4387c26b-f39f-4faa-a089-4bc199f02f05'::uuid,'1-Tier Chocolate Flavored Cake',1,1500.00,'2026-11-22 12:39:00+08','Congratulations'),
('2026-11-23',1,'Pre-Order','online','4387c26b-f39f-4faa-a089-4bc199f02f05'::uuid,'1-Tier Chocolate Flavored Cake',1,1500.00,'2026-11-23 10:58:00+08','Happy Birthday Papa'),
('2026-11-23',2,'Pre-Order','walk-in','72d14dcd-43c6-45ac-b1a9-a88dbe4a238a'::uuid,'2-Tier Chocolate Flavoured Cake',1,2800.00,'2026-11-23 11:06:00+08',''),
('2026-11-23',3,'Pre-Order','online','4387c26b-f39f-4faa-a089-4bc199f02f05'::uuid,'1-Tier Chocolate Flavored Cake',1,1800.00,'2026-11-23 13:51:00+08',''),
('2026-11-24',1,'Pre-Order','walk-in','72d14dcd-43c6-45ac-b1a9-a88dbe4a238a'::uuid,'2-Tier Chocolate Flavoured Cake',2,2200.00,'2026-11-24 10:08:00+08','Congratulations'),
('2026-11-24',2,'Pre-Order','online','72d14dcd-43c6-45ac-b1a9-a88dbe4a238a'::uuid,'2-Tier Chocolate Flavoured Cake',1,2500.00,'2026-11-24 13:21:00+08',''),
('2026-11-25',1,'Pre-Order','online','2d7abac6-05b3-4c26-8a2c-e4b5c2e1b4b7'::uuid,'3-Tier Chocolate Flavored Cake',1,3800.00,'2026-11-25 10:07:00+08',''),
('2026-11-25',2,'Pre-Order','online','4387c26b-f39f-4faa-a089-4bc199f02f05'::uuid,'1-Tier Chocolate Flavored Cake',1,1500.00,'2026-11-25 12:53:00+08',''),
('2026-11-25',3,'Buy Now','walk-in','b1b418d9-ed66-4333-9f93-31a2545c9e96'::uuid,'Balloons',30,35.00,'2026-11-25 13:15:00+08',''),
('2026-11-26',1,'Pre-Order','online','72d14dcd-43c6-45ac-b1a9-a88dbe4a238a'::uuid,'2-Tier Chocolate Flavoured Cake',1,2800.00,'2026-11-26 10:11:00+08','Happy Birthday'),
('2026-11-26',2,'Pre-Order','online','4387c26b-f39f-4faa-a089-4bc199f02f05'::uuid,'1-Tier Chocolate Flavored Cake',1,1500.00,'2026-11-26 13:26:00+08','Happy Birthday Mama'),
('2026-11-26',3,'Pre-Order','walk-in','2d7abac6-05b3-4c26-8a2c-e4b5c2e1b4b7'::uuid,'3-Tier Chocolate Flavored Cake',1,2500.00,'2026-11-26 14:58:00+08',''),
('2026-11-27',1,'Pre-Order','online','2d7abac6-05b3-4c26-8a2c-e4b5c2e1b4b7'::uuid,'3-Tier Chocolate Flavored Cake',1,3000.00,'2026-11-27 09:17:00+08',''),
('2026-11-27',2,'Pre-Order','online','72d14dcd-43c6-45ac-b1a9-a88dbe4a238a'::uuid,'2-Tier Chocolate Flavoured Cake',1,1800.00,'2026-11-27 10:00:00+08',''),
('2026-11-27',3,'Pre-Order','walk-in','72d14dcd-43c6-45ac-b1a9-a88dbe4a238a'::uuid,'2-Tier Chocolate Flavoured Cake',1,2200.00,'2026-11-27 14:33:00+08','Happy Birthday'),
('2026-11-27',4,'Buy Now','walk-in','b1b418d9-ed66-4333-9f93-31a2545c9e96'::uuid,'Balloons',25,35.00,'2026-11-27 15:37:00+08',''),
('2026-11-28',1,'Pre-Order','online','4387c26b-f39f-4faa-a089-4bc199f02f05'::uuid,'1-Tier Chocolate Flavored Cake',1,1800.00,'2026-11-28 12:22:00+08','Happy Anniversary'),
('2026-11-28',2,'Pre-Order','online','4387c26b-f39f-4faa-a089-4bc199f02f05'::uuid,'1-Tier Chocolate Flavored Cake',1,1800.00,'2026-11-28 13:51:00+08','Happy Birthday'),
('2026-11-28',3,'Pre-Order','online','2d7abac6-05b3-4c26-8a2c-e4b5c2e1b4b7'::uuid,'3-Tier Chocolate Flavored Cake',1,2500.00,'2026-11-28 13:55:00+08',''),
('2026-11-28',4,'Pre-Order','online','4387c26b-f39f-4faa-a089-4bc199f02f05'::uuid,'1-Tier Chocolate Flavored Cake',1,1500.00,'2026-11-28 14:00:00+08','Happy Monthsary'),
('2026-11-28',5,'Pre-Order','online','4387c26b-f39f-4faa-a089-4bc199f02f05'::uuid,'1-Tier Chocolate Flavored Cake',1,1800.00,'2026-11-28 15:58:00+08','Happy Birthday'),
('2026-11-29',1,'Pre-Order','online','72d14dcd-43c6-45ac-b1a9-a88dbe4a238a'::uuid,'2-Tier Chocolate Flavoured Cake',1,2200.00,'2026-11-29 10:03:00+08','Happy Anniversary'),
('2026-11-29',2,'Pre-Order','walk-in','4387c26b-f39f-4faa-a089-4bc199f02f05'::uuid,'1-Tier Chocolate Flavored Cake',1,1800.00,'2026-11-29 12:02:00+08','Congratulations'),
('2026-11-29',3,'Pre-Order','online','72d14dcd-43c6-45ac-b1a9-a88dbe4a238a'::uuid,'2-Tier Chocolate Flavoured Cake',1,1800.00,'2026-11-29 12:09:00+08','Happy Birthday'),
('2026-11-29',4,'Pre-Order','online','72d14dcd-43c6-45ac-b1a9-a88dbe4a238a'::uuid,'2-Tier Chocolate Flavoured Cake',1,1800.00,'2026-11-29 12:48:00+08','Happy Birthday'),
('2026-11-29',5,'Pre-Order','walk-in','4387c26b-f39f-4faa-a089-4bc199f02f05'::uuid,'1-Tier Chocolate Flavored Cake',1,1800.00,'2026-11-29 16:40:00+08',''),
('2026-11-30',1,'Pre-Order','online','72d14dcd-43c6-45ac-b1a9-a88dbe4a238a'::uuid,'2-Tier Chocolate Flavoured Cake',1,2200.00,'2026-11-30 12:55:00+08','Happy Birthday'),
('2026-11-30',2,'Pre-Order','walk-in','4387c26b-f39f-4faa-a089-4bc199f02f05'::uuid,'1-Tier Chocolate Flavored Cake',2,1500.00,'2026-11-30 14:49:00+08',''),
('2026-11-30',3,'Pre-Order','walk-in','2d7abac6-05b3-4c26-8a2c-e4b5c2e1b4b7'::uuid,'3-Tier Chocolate Flavored Cake',1,2800.00,'2026-11-30 16:26:00+08',''),
('2026-11-30',4,'Buy Now','online','b1b418d9-ed66-4333-9f93-31a2545c9e96'::uuid,'Balloons',40,32.00,'2026-11-30 17:40:00+08',''),
('2026-12-01',1,'Pre-Order','online','2d7abac6-05b3-4c26-8a2c-e4b5c2e1b4b7'::uuid,'3-Tier Chocolate Flavored Cake',1,2800.00,'2026-12-01 10:31:00+08',''),
('2026-12-01',2,'Pre-Order','walk-in','4387c26b-f39f-4faa-a089-4bc199f02f05'::uuid,'1-Tier Chocolate Flavored Cake',1,1500.00,'2026-12-01 13:42:00+08',''),
('2026-12-02',1,'Pre-Order','online','4387c26b-f39f-4faa-a089-4bc199f02f05'::uuid,'1-Tier Chocolate Flavored Cake',1,1500.00,'2026-12-02 09:48:00+08',''),
('2026-12-02',2,'Pre-Order','walk-in','72d14dcd-43c6-45ac-b1a9-a88dbe4a238a'::uuid,'2-Tier Chocolate Flavoured Cake',1,2000.00,'2026-12-02 12:48:00+08',''),
('2026-12-02',3,'Pre-Order','walk-in','72d14dcd-43c6-45ac-b1a9-a88dbe4a238a'::uuid,'2-Tier Chocolate Flavoured Cake',1,2500.00,'2026-12-02 14:58:00+08','Happy Anniversary'),
('2026-12-02',4,'Pre-Order','online','72d14dcd-43c6-45ac-b1a9-a88dbe4a238a'::uuid,'2-Tier Chocolate Flavoured Cake',1,2000.00,'2026-12-02 15:28:00+08',''),
('2026-12-03',1,'Pre-Order','walk-in','2d7abac6-05b3-4c26-8a2c-e4b5c2e1b4b7'::uuid,'3-Tier Chocolate Flavored Cake',1,3000.00,'2026-12-03 11:04:00+08',''),
('2026-12-03',2,'Pre-Order','walk-in','2d7abac6-05b3-4c26-8a2c-e4b5c2e1b4b7'::uuid,'3-Tier Chocolate Flavored Cake',1,3000.00,'2026-12-03 11:19:00+08','Happy Anniversary'),
('2026-12-03',3,'Buy Now','walk-in','b1b418d9-ed66-4333-9f93-31a2545c9e96'::uuid,'Balloons',25,35.00,'2026-12-03 16:56:00+08',''),
('2026-12-04',1,'Pre-Order','walk-in','4387c26b-f39f-4faa-a089-4bc199f02f05'::uuid,'1-Tier Chocolate Flavored Cake',1,1800.00,'2026-12-04 09:13:00+08','Happy Anniversary'),
('2026-12-04',2,'Pre-Order','online','4387c26b-f39f-4faa-a089-4bc199f02f05'::uuid,'1-Tier Chocolate Flavored Cake',1,1800.00,'2026-12-04 10:46:00+08',''),
('2026-12-04',3,'Pre-Order','walk-in','72d14dcd-43c6-45ac-b1a9-a88dbe4a238a'::uuid,'2-Tier Chocolate Flavoured Cake',1,1800.00,'2026-12-04 14:25:00+08',''),
('2026-12-04',4,'Pre-Order','walk-in','72d14dcd-43c6-45ac-b1a9-a88dbe4a238a'::uuid,'2-Tier Chocolate Flavoured Cake',1,2200.00,'2026-12-04 15:14:00+08',''),
('2026-12-04',5,'Buy Now','walk-in','5616bf84-5c14-4f8a-a368-1a74c6b2d531'::uuid,'3Ã—4ft Tarpaulin',1,500.00,'2026-12-04 16:14:00+08',''),
('2026-12-05',1,'Pre-Order','online','72d14dcd-43c6-45ac-b1a9-a88dbe4a238a'::uuid,'2-Tier Chocolate Flavoured Cake',2,1800.00,'2026-12-05 09:03:00+08','Happy Monthsary'),
('2026-12-05',2,'Pre-Order','online','72d14dcd-43c6-45ac-b1a9-a88dbe4a238a'::uuid,'2-Tier Chocolate Flavoured Cake',1,2000.00,'2026-12-05 13:34:00+08',''),
('2026-12-05',3,'Pre-Order','walk-in','2d7abac6-05b3-4c26-8a2c-e4b5c2e1b4b7'::uuid,'3-Tier Chocolate Flavored Cake',1,3500.00,'2026-12-05 14:10:00+08',''),
('2026-12-06',1,'Pre-Order','online','4387c26b-f39f-4faa-a089-4bc199f02f05'::uuid,'1-Tier Chocolate Flavored Cake',1,1800.00,'2026-12-06 09:25:00+08',''),
('2026-12-06',2,'Pre-Order','walk-in','2d7abac6-05b3-4c26-8a2c-e4b5c2e1b4b7'::uuid,'3-Tier Chocolate Flavored Cake',2,3000.00,'2026-12-06 11:00:00+08','Happy Monthsary'),
('2026-12-06',3,'Pre-Order','walk-in','72d14dcd-43c6-45ac-b1a9-a88dbe4a238a'::uuid,'2-Tier Chocolate Flavoured Cake',1,2000.00,'2026-12-06 16:04:00+08',''),
('2026-12-07',1,'Pre-Order','online','72d14dcd-43c6-45ac-b1a9-a88dbe4a238a'::uuid,'2-Tier Chocolate Flavoured Cake',1,2000.00,'2026-12-07 11:51:00+08',''),
('2026-12-07',2,'Pre-Order','online','2d7abac6-05b3-4c26-8a2c-e4b5c2e1b4b7'::uuid,'3-Tier Chocolate Flavored Cake',1,2800.00,'2026-12-07 12:40:00+08','Happy Birthday Papa'),
('2026-12-07',3,'Buy Now','online','5616bf84-5c14-4f8a-a368-1a74c6b2d531'::uuid,'3Ã—4ft Tarpaulin',1,600.00,'2026-12-07 15:40:00+08',''),
('2026-12-08',1,'Pre-Order','walk-in','2d7abac6-05b3-4c26-8a2c-e4b5c2e1b4b7'::uuid,'3-Tier Chocolate Flavored Cake',1,3800.00,'2026-12-08 15:06:00+08',''),
('2026-12-08',2,'Pre-Order','walk-in','72d14dcd-43c6-45ac-b1a9-a88dbe4a238a'::uuid,'2-Tier Chocolate Flavoured Cake',1,1800.00,'2026-12-08 15:39:00+08',''),
('2026-12-08',3,'Pre-Order','online','4387c26b-f39f-4faa-a089-4bc199f02f05'::uuid,'1-Tier Chocolate Flavored Cake',1,1800.00,'2026-12-08 16:14:00+08',''),
('2026-12-09',1,'Pre-Order','online','2d7abac6-05b3-4c26-8a2c-e4b5c2e1b4b7'::uuid,'3-Tier Chocolate Flavored Cake',1,2800.00,'2026-12-09 11:18:00+08','Congratulations'),
('2026-12-09',2,'Pre-Order','online','72d14dcd-43c6-45ac-b1a9-a88dbe4a238a'::uuid,'2-Tier Chocolate Flavoured Cake',1,2800.00,'2026-12-09 15:02:00+08',''),
('2026-12-10',1,'Pre-Order','walk-in','2d7abac6-05b3-4c26-8a2c-e4b5c2e1b4b7'::uuid,'3-Tier Chocolate Flavored Cake',1,3000.00,'2026-12-10 12:22:00+08',''),
('2026-12-10',2,'Pre-Order','online','2d7abac6-05b3-4c26-8a2c-e4b5c2e1b4b7'::uuid,'3-Tier Chocolate Flavored Cake',1,2500.00,'2026-12-10 16:30:00+08',''),
('2026-12-11',1,'Pre-Order','online','2d7abac6-05b3-4c26-8a2c-e4b5c2e1b4b7'::uuid,'3-Tier Chocolate Flavored Cake',1,2500.00,'2026-12-11 12:46:00+08',''),
('2026-12-11',2,'Pre-Order','walk-in','72d14dcd-43c6-45ac-b1a9-a88dbe4a238a'::uuid,'2-Tier Chocolate Flavoured Cake',1,2500.00,'2026-12-11 13:03:00+08',''),
('2026-12-11',3,'Pre-Order','online','4387c26b-f39f-4faa-a089-4bc199f02f05'::uuid,'1-Tier Chocolate Flavored Cake',1,1500.00,'2026-12-11 14:10:00+08','Happy Birthday'),
('2026-12-11',4,'Pre-Order','online','4387c26b-f39f-4faa-a089-4bc199f02f05'::uuid,'1-Tier Chocolate Flavored Cake',2,1500.00,'2026-12-11 15:03:00+08','Happy Birthday Papa'),
('2026-12-12',1,'Pre-Order','online','4387c26b-f39f-4faa-a089-4bc199f02f05'::uuid,'1-Tier Chocolate Flavored Cake',1,1500.00,'2026-12-12 10:44:00+08',''),
('2026-12-12',2,'Pre-Order','walk-in','72d14dcd-43c6-45ac-b1a9-a88dbe4a238a'::uuid,'2-Tier Chocolate Flavoured Cake',1,1800.00,'2026-12-12 12:38:00+08',''),
('2026-12-12',3,'Pre-Order','online','4387c26b-f39f-4faa-a089-4bc199f02f05'::uuid,'1-Tier Chocolate Flavored Cake',1,1500.00,'2026-12-12 13:59:00+08','Happy Birthday'),
('2026-12-12',4,'Pre-Order','online','2d7abac6-05b3-4c26-8a2c-e4b5c2e1b4b7'::uuid,'3-Tier Chocolate Flavored Cake',1,2500.00,'2026-12-12 14:30:00+08',''),
('2026-12-12',5,'Pre-Order','walk-in','72d14dcd-43c6-45ac-b1a9-a88dbe4a238a'::uuid,'2-Tier Chocolate Flavoured Cake',1,1800.00,'2026-12-12 15:55:00+08',''),
('2026-12-12',6,'Buy Now','online','5616bf84-5c14-4f8a-a368-1a74c6b2d531'::uuid,'3Ã—4ft Tarpaulin',1,500.00,'2026-12-12 17:01:00+08',''),
('2026-12-13',1,'Pre-Order','online','72d14dcd-43c6-45ac-b1a9-a88dbe4a238a'::uuid,'2-Tier Chocolate Flavoured Cake',1,1800.00,'2026-12-13 09:36:00+08',''),
('2026-12-13',2,'Pre-Order','online','72d14dcd-43c6-45ac-b1a9-a88dbe4a238a'::uuid,'2-Tier Chocolate Flavoured Cake',1,2000.00,'2026-12-13 11:03:00+08',''),
('2026-12-13',3,'Pre-Order','online','72d14dcd-43c6-45ac-b1a9-a88dbe4a238a'::uuid,'2-Tier Chocolate Flavoured Cake',1,2500.00,'2026-12-13 15:51:00+08',''),
('2026-12-13',4,'Pre-Order','online','4387c26b-f39f-4faa-a089-4bc199f02f05'::uuid,'1-Tier Chocolate Flavored Cake',1,1500.00,'2026-12-13 16:56:00+08',''),
('2026-12-13',5,'Buy Now','online','5616bf84-5c14-4f8a-a368-1a74c6b2d531'::uuid,'3Ã—4ft Tarpaulin',1,600.00,'2026-12-13 17:21:00+08',''),
('2026-12-14',1,'Pre-Order','walk-in','4387c26b-f39f-4faa-a089-4bc199f02f05'::uuid,'1-Tier Chocolate Flavored Cake',1,1500.00,'2026-12-14 09:49:00+08',''),
('2026-12-14',2,'Pre-Order','walk-in','4387c26b-f39f-4faa-a089-4bc199f02f05'::uuid,'1-Tier Chocolate Flavored Cake',2,1800.00,'2026-12-14 13:36:00+08',''),
('2026-12-14',3,'Pre-Order','online','4387c26b-f39f-4faa-a089-4bc199f02f05'::uuid,'1-Tier Chocolate Flavored Cake',2,1800.00,'2026-12-14 15:24:00+08',''),
('2026-12-14',4,'Buy Now','walk-in','b1b418d9-ed66-4333-9f93-31a2545c9e96'::uuid,'Balloons',40,30.00,'2026-12-14 15:28:00+08',''),
('2026-12-15',1,'Pre-Order','online','72d14dcd-43c6-45ac-b1a9-a88dbe4a238a'::uuid,'2-Tier Chocolate Flavoured Cake',1,2500.00,'2026-12-15 09:14:00+08','Happy Birthday'),
('2026-12-15',2,'Pre-Order','online','72d14dcd-43c6-45ac-b1a9-a88dbe4a238a'::uuid,'2-Tier Chocolate Flavoured Cake',1,2200.00,'2026-12-15 09:15:00+08',''),
('2026-12-15',3,'Buy Now','online','5616bf84-5c14-4f8a-a368-1a74c6b2d531'::uuid,'3Ã—4ft Tarpaulin',1,500.00,'2026-12-15 09:20:00+08','');

CREATE TEMP TABLE fixture_expenses (
  purchase_date date NOT NULL,
  item_type public.inv_item_type NOT NULL,
  item_name text NOT NULL,
  quantity numeric(12,4) NOT NULL,
  cost numeric(10,2) NOT NULL,
  expiration_date date,
  unit text NOT NULL
) ON COMMIT DROP;

CREATE TEMP TABLE fixture_unit_costs (
  item_type public.inv_item_type NOT NULL,
  item_name text NOT NULL,
  unit text NOT NULL,
  unit_cost numeric(12,5) NOT NULL,
  shelf_life_days integer,
  PRIMARY KEY(item_type,item_name,unit)
) ON COMMIT DROP;

-- Weighted unit costs from historical Restock logs.
INSERT INTO fixture_unit_costs(item_type,item_name,unit,unit_cost,shelf_life_days) VALUES
('raw','All-Purpose Flour','g',0.04268,180),
('raw','Cocoa Powder','g',0.27160,365),
('raw','White Sugar','g',0.06596,365),
('raw','Eggs','pcs',7.27500,21),
('raw','Unsalted Butter','g',0.36860,90),
('raw','Whipping Cream','ml',0.16005,120),
('raw','Chocolate Ganache / Frosting','g',0.22310,270),
('raw','Evaporated Milk','ml',0.06984,120),
('raw','Baking Powder','g',0.23280,365),
('material','Tall Cake Box (1-Tier)','pcs',36.86000,NULL),
('material','2-Tier Cake Box','pcs',82.45000,NULL),
('material','Heavy-Duty Tall Box, Base & Dowels (3-Tier)','set',140.65000,NULL);

CREATE TEMP TABLE fixture_out_template (
  product_id uuid NOT NULL,
  item_type public.inv_item_type NOT NULL,
  item_name text NOT NULL,
  quantity_per_unit numeric(12,4) NOT NULL,
  unit text NOT NULL,
  action text NOT NULL,
  PRIMARY KEY(product_id,item_name)
) ON COMMIT DROP;

-- Per-unit deductions follow the historical Production Deduction and
-- Order Allocation / Out rows in sql-may-nov.sql.
INSERT INTO fixture_out_template(product_id,item_type,item_name,quantity_per_unit,unit,action) VALUES
('4387c26b-f39f-4faa-a089-4bc199f02f05'::uuid,'raw','All-Purpose Flour',320,'g','Production Deduction'),
('4387c26b-f39f-4faa-a089-4bc199f02f05'::uuid,'raw','Cocoa Powder',85,'g','Production Deduction'),
('4387c26b-f39f-4faa-a089-4bc199f02f05'::uuid,'raw','White Sugar',300,'g','Production Deduction'),
('4387c26b-f39f-4faa-a089-4bc199f02f05'::uuid,'raw','Eggs',4,'pcs','Production Deduction'),
('4387c26b-f39f-4faa-a089-4bc199f02f05'::uuid,'raw','Unsalted Butter',150,'g','Production Deduction'),
('4387c26b-f39f-4faa-a089-4bc199f02f05'::uuid,'raw','Whipping Cream',250,'ml','Production Deduction'),
('4387c26b-f39f-4faa-a089-4bc199f02f05'::uuid,'raw','Chocolate Ganache / Frosting',250,'g','Production Deduction'),
('4387c26b-f39f-4faa-a089-4bc199f02f05'::uuid,'raw','Evaporated Milk',250,'ml','Production Deduction'),
('4387c26b-f39f-4faa-a089-4bc199f02f05'::uuid,'raw','Baking Powder',18,'g','Production Deduction'),
('4387c26b-f39f-4faa-a089-4bc199f02f05'::uuid,'material','Tall Cake Box (1-Tier)',1,'pcs','Production Deduction'),
('72d14dcd-43c6-45ac-b1a9-a88dbe4a238a'::uuid,'raw','All-Purpose Flour',680,'g','Production Deduction'),
('72d14dcd-43c6-45ac-b1a9-a88dbe4a238a'::uuid,'raw','Cocoa Powder',180,'g','Production Deduction'),
('72d14dcd-43c6-45ac-b1a9-a88dbe4a238a'::uuid,'raw','White Sugar',620,'g','Production Deduction'),
('72d14dcd-43c6-45ac-b1a9-a88dbe4a238a'::uuid,'raw','Eggs',8,'pcs','Production Deduction'),
('72d14dcd-43c6-45ac-b1a9-a88dbe4a238a'::uuid,'raw','Unsalted Butter',320,'g','Production Deduction'),
('72d14dcd-43c6-45ac-b1a9-a88dbe4a238a'::uuid,'raw','Whipping Cream',500,'ml','Production Deduction'),
('72d14dcd-43c6-45ac-b1a9-a88dbe4a238a'::uuid,'raw','Chocolate Ganache / Frosting',520,'g','Production Deduction'),
('72d14dcd-43c6-45ac-b1a9-a88dbe4a238a'::uuid,'raw','Evaporated Milk',500,'ml','Production Deduction'),
('72d14dcd-43c6-45ac-b1a9-a88dbe4a238a'::uuid,'raw','Baking Powder',35,'g','Production Deduction'),
('72d14dcd-43c6-45ac-b1a9-a88dbe4a238a'::uuid,'material','2-Tier Cake Box',1,'pcs','Production Deduction'),
('2d7abac6-05b3-4c26-8a2c-e4b5c2e1b4b7'::uuid,'raw','All-Purpose Flour',1150,'g','Production Deduction'),
('2d7abac6-05b3-4c26-8a2c-e4b5c2e1b4b7'::uuid,'raw','Cocoa Powder',300,'g','Production Deduction'),
('2d7abac6-05b3-4c26-8a2c-e4b5c2e1b4b7'::uuid,'raw','White Sugar',1050,'g','Production Deduction'),
('2d7abac6-05b3-4c26-8a2c-e4b5c2e1b4b7'::uuid,'raw','Eggs',14,'pcs','Production Deduction'),
('2d7abac6-05b3-4c26-8a2c-e4b5c2e1b4b7'::uuid,'raw','Unsalted Butter',540,'g','Production Deduction'),
('2d7abac6-05b3-4c26-8a2c-e4b5c2e1b4b7'::uuid,'raw','Whipping Cream',850,'ml','Production Deduction'),
('2d7abac6-05b3-4c26-8a2c-e4b5c2e1b4b7'::uuid,'raw','Chocolate Ganache / Frosting',880,'g','Production Deduction'),
('2d7abac6-05b3-4c26-8a2c-e4b5c2e1b4b7'::uuid,'raw','Evaporated Milk',850,'ml','Production Deduction'),
('2d7abac6-05b3-4c26-8a2c-e4b5c2e1b4b7'::uuid,'raw','Baking Powder',55,'g','Production Deduction'),
('2d7abac6-05b3-4c26-8a2c-e4b5c2e1b4b7'::uuid,'material','Heavy-Duty Tall Box, Base & Dowels (3-Tier)',1,'set','Production Deduction');

CREATE TEMP TABLE fixture_outs (
  order_date date NOT NULL,
  order_sequence integer NOT NULL,
  item_type public.inv_item_type NOT NULL,
  item_name text NOT NULL,
  quantity numeric(12,4) NOT NULL,
  unit text NOT NULL,
  action text NOT NULL,
  created_at timestamptz NOT NULL,
  PRIMARY KEY(order_date,order_sequence,item_name)
) ON COMMIT DROP;

INSERT INTO fixture_outs(order_date,order_sequence,item_type,item_name,quantity,unit,action,created_at)
SELECT
  d.order_date,
  d.order_sequence,
  t.item_type,
  t.item_name,
  round(d.quantity*t.quantity_per_unit,4),
  t.unit,
  t.action,
  d.created_at
FROM fixture_orders d
JOIN fixture_out_template t ON t.product_id=d.product_id;

DO $$ BEGIN
  IF EXISTS (
    SELECT 1
    FROM fixture_outs o
    WHERE NOT EXISTS (
      SELECT 1
      FROM fixture_unit_costs c
      WHERE c.item_type=o.item_type
        AND lower(c.item_name)=lower(o.item_name)
        AND c.unit=o.unit
    )
  ) THEN
    RAISE EXCEPTION 'An OUT item has no matching historical unit cost';
  END IF;
END $$;

INSERT INTO fixture_expenses(purchase_date,item_type,item_name,quantity,cost,expiration_date,unit)
SELECT
  o.order_date,
  o.item_type,
  o.item_name,
  sum(o.quantity),
  round(sum(o.quantity*c.unit_cost),2),
  CASE WHEN c.shelf_life_days IS NULL THEN NULL ELSE o.order_date+c.shelf_life_days END,
  o.unit
FROM fixture_outs o
JOIN fixture_unit_costs c
  ON c.item_type=o.item_type
 AND lower(c.item_name)=lower(o.item_name)
 AND c.unit=o.unit
GROUP BY o.order_date,o.item_type,o.item_name,c.unit_cost,c.shelf_life_days,o.unit;

DO $$
DECLARE
  missing_items text;
BEGIN
  IF EXISTS (
    SELECT 1 FROM fixture_orders d
    WHERE NOT EXISTS (SELECT 1 FROM public.products p WHERE p.id=d.product_id)
  ) THEN RAISE EXCEPTION 'A sales product is missing from public.products'; END IF;

  SELECT string_agg(DISTINCT e.item_type || ': ' || e.item_name, '; ')
  INTO missing_items
  FROM fixture_expenses e
  WHERE (e.item_type='raw' AND NOT EXISTS (SELECT 1 FROM public.raw_ingredients i WHERE lower(i.name)=lower(e.item_name)))
     OR (e.item_type='material' AND NOT EXISTS (SELECT 1 FROM public.celebration_materials m WHERE lower(m.name)=lower(e.item_name)));
  IF missing_items IS NOT NULL THEN
    RAISE EXCEPTION 'Restock item(s) missing from inventory: %', missing_items;
  END IF;

  SELECT string_agg(DISTINCT t.item_type || ': ' || t.item_name, '; ')
  INTO missing_items
  FROM fixture_out_template t
  WHERE (t.item_type='raw' AND NOT EXISTS (SELECT 1 FROM public.raw_ingredients i WHERE lower(i.name)=lower(t.item_name)))
     OR (t.item_type='material' AND NOT EXISTS (SELECT 1 FROM public.celebration_materials m WHERE lower(m.name)=lower(t.item_name)));
  IF missing_items IS NOT NULL THEN
    RAISE EXCEPTION 'OUT item(s) missing from inventory: %', missing_items;
  END IF;

  IF EXISTS (
    SELECT 1 FROM fixture_orders d
    WHERE EXISTS (SELECT 1 FROM fixture_out_template t WHERE t.product_id=d.product_id)
      AND NOT EXISTS (
      SELECT 1 FROM fixture_outs o
      WHERE o.order_date=d.order_date AND o.order_sequence=d.order_sequence
    )
  ) THEN RAISE EXCEPTION 'An order has no matching OUT rows'; END IF;
END $$;

-- Active IN batches and OUT rows with other actions are not deleted below; only consumed restock rows
-- and the known production / order OUT rows are replaced.
DO $$
DECLARE
  kept_batches integer;
BEGIN
  SELECT count(*) INTO kept_batches
  FROM public.inventory_logs l
  WHERE l.created_at >= (SELECT min(order_date)::timestamptz FROM fixture_orders)
    AND l.created_at < (SELECT (max(order_date) + 1)::timestamptz FROM fixture_orders)
    AND l.transaction_type = 'IN'
    AND l.voided_at IS NULL
    AND COALESCE(l.remaining_quantity, 0) > 0
    AND lower(btrim(COALESCE(l.action, ''))) <> 'void waste (pagtatama)';
  RAISE NOTICE 'Keeping % active IN batch(es) in the date range', kept_batches;
END $$;

-- Preserve corrected orders so their transaction_corrections audit history remains valid.
CREATE TEMP TABLE fixture_preserved_orders ON COMMIT DROP AS
SELECT o.id
FROM public.orders o
WHERE o.created_at >= (SELECT min(order_date)::timestamptz FROM fixture_orders)
  AND o.created_at < (SELECT (max(order_date) + 1)::timestamptz FROM fixture_orders)
  AND EXISTS (
    SELECT 1 FROM public.transaction_corrections c WHERE c.order_id = o.id
  );

-- Replace orders in the date range, except orders with correction history.
DELETE FROM public.orders o
USING (
  SELECT
    min(order_date)::timestamptz AS starts_at,
    (max(order_date) + 1)::timestamptz AS ends_at
  FROM fixture_orders
) AS date_range
WHERE o.created_at >= date_range.starts_at
  AND o.created_at < date_range.ends_at
  AND NOT EXISTS (
    SELECT 1 FROM public.transaction_corrections c WHERE c.order_id = o.id
  );

-- Replace restock and sales-consumption logs, but retain waste history.
-- The 'simulated ...' action names below only clear rows left by the earlier load of this file.
DELETE FROM public.inventory_logs l
USING (
  SELECT
    min(order_date)::timestamptz AS starts_at,
    (max(order_date) + 1)::timestamptz AS ends_at
  FROM fixture_orders
) AS date_range
WHERE l.created_at >= date_range.starts_at
  AND l.created_at < date_range.ends_at
  AND l.voided_at IS NULL
  AND (
    (
      l.transaction_type = 'IN'
      AND COALESCE(l.remaining_quantity, 0) = 0
      AND lower(btrim(COALESCE(l.action, ''))) NOT IN ('waste', 'void waste (pagtatama)')
    )
    OR (
      l.transaction_type = 'OUT'
      AND lower(btrim(COALESCE(l.action, ''))) IN (
        'production',
        'production deduction',
        'order allocation',
        'order allocation / out',
        'simulated production deduction',
        'simulated order allocation / out'
      )
    )
  );

-- Clean up the action labels of the kept batches so they read as ordinary restocks.
-- Only the label changes; quantity, remaining_quantity, cost, dates and expiration stay as they are.
UPDATE public.inventory_logs l
SET action = 'Restock'
WHERE l.created_at >= (SELECT min(order_date)::timestamptz FROM fixture_orders)
  AND l.created_at < (SELECT (max(order_date) + 1)::timestamptz FROM fixture_orders)
  AND l.transaction_type = 'IN'
  AND l.voided_at IS NULL
  AND COALESCE(l.remaining_quantity, 0) > 0
  AND (
    lower(COALESCE(l.action, '')) LIKE '%supplier%'
    OR lower(COALESCE(l.action, '')) LIKE '%demo%'
    OR lower(COALESCE(l.action, '')) LIKE '%seed%'
  );

INSERT INTO public.orders(id,order_type,source,status,subtotal,additional_charge,additional_charge_details,discount,grand_total,payment_type,amount_paid,balance,pickup_date,created_at,updated_at)
SELECT
  md5('cakelytics-orders:' || to_char(d.order_date,'YYYY-MM-DD') || ':' || d.order_sequence)::uuid,
  d.order_type,
  d.source,
  'Completed',
  d.quantity*d.unit_price,
  0,
  '{}'::jsonb,
  '{}'::jsonb,
  d.quantity*d.unit_price,
  'full',
  d.quantity*d.unit_price,
  0,
  CASE WHEN d.order_type='Pre-Order' THEN d.order_date ELSE NULL END,
  d.created_at,
  d.created_at
FROM fixture_orders d;

INSERT INTO public.order_items(order_id,product_id,product_name,quantity,unit_price,total_price,special_instructions)
SELECT
  md5('cakelytics-orders:' || to_char(d.order_date,'YYYY-MM-DD') || ':' || d.order_sequence)::uuid,
  d.product_id,
  d.product_name,
  d.quantity,
  d.unit_price,
  d.quantity*d.unit_price,
  d.special_instructions
FROM fixture_orders d;

INSERT INTO public.inventory_logs(id,item_type,item_name,transaction_type,quantity,cost,action,created_at,voided_at,expiration_date,remaining_quantity,raw_ingredient_id,material_id,unit,remaining_unit)
SELECT
  md5('cakelytics-restock:' || to_char(e.purchase_date,'YYYY-MM-DD') || ':' || e.item_name)::uuid,
  e.item_type,
  e.item_name,
  'IN',
  e.quantity,
  e.cost,
  'Restock',
  e.purchase_date + time '08:00',
  NULL,
  e.expiration_date,
  0,
  CASE WHEN e.item_type='raw' THEN (SELECT i.id FROM public.raw_ingredients i WHERE lower(i.name)=lower(e.item_name) ORDER BY i.id LIMIT 1) ELSE NULL END,
  CASE WHEN e.item_type='material' THEN (SELECT m.id FROM public.celebration_materials m WHERE lower(m.name)=lower(e.item_name) ORDER BY m.id LIMIT 1) ELSE NULL END,
  e.unit,
  e.unit
FROM fixture_expenses e;

INSERT INTO public.inventory_logs(id,item_type,item_name,transaction_type,quantity,cost,action,created_at,voided_at,expiration_date,remaining_quantity,raw_ingredient_id,material_id,unit,remaining_unit)
SELECT
  md5('cakelytics-out:' || to_char(d.order_date,'YYYY-MM-DD') || ':' || d.order_sequence || ':' || d.item_name)::uuid,
  d.item_type,
  d.item_name,
  'OUT',
  d.quantity,
  0,
  d.action,
  d.created_at,
  NULL,
  NULL,
  0,
  CASE WHEN d.item_type='raw' THEN (SELECT i.id FROM public.raw_ingredients i WHERE lower(i.name)=lower(d.item_name) ORDER BY i.id LIMIT 1) ELSE NULL END,
  CASE WHEN d.item_type='material' THEN (SELECT m.id FROM public.celebration_materials m WHERE lower(m.name)=lower(d.item_name) ORDER BY m.id LIMIT 1) ELSE NULL END,
  d.unit,
  d.unit
FROM fixture_outs d;

DO $$
DECLARE
  day_count integer;
  minimum_daily_sales numeric;
  maximum_daily_sales numeric;
  expected_sales numeric;
  expected_order_count integer;
  inserted_order_count integer;
  inserted_sales numeric;
  window_order_count integer;
  item_count integer;
  expense_count integer;
  total_expenses numeric;
  expected_expense_count integer;
  expected_total_expenses numeric;
  expense_day_count integer;
  invalid_expense_day_count integer;
  window_expense_count integer;
  out_count integer;
  expected_out_count integer;
  window_out_count integer;
BEGIN
  SELECT count(*),min(daily_sales),max(daily_sales),sum(daily_sales)
  INTO day_count,minimum_daily_sales,maximum_daily_sales,expected_sales
  FROM (
    SELECT order_date,sum(quantity*unit_price) AS daily_sales
    FROM fixture_orders
    GROUP BY order_date
  ) daily;
  SELECT count(*),sum(quantity*unit_price)
  INTO expected_order_count,inserted_sales
  FROM fixture_orders;
  IF day_count<>30 OR expected_order_count<>102 OR expected_sales<>220580.00
     OR minimum_daily_sales<4000.00 OR maximum_daily_sales>=10000.00 THEN
    RAISE EXCEPTION 'Sales validation failed: days %, orders %, total %, min/day %, max/day %',
      day_count,expected_order_count,expected_sales,minimum_daily_sales,maximum_daily_sales;
  END IF;
  IF (SELECT min(order_date) FROM fixture_orders)<>'2026-11-16'::date
     OR (SELECT max(order_date) FROM fixture_orders)<>'2026-12-15'::date THEN
    RAISE EXCEPTION 'Sales dates must cover Nov 16-Dec 15, 2026';
  END IF;
  SELECT count(*),coalesce(sum(o.amount_paid),0)
  INTO inserted_order_count,inserted_sales
  FROM public.orders o
  JOIN fixture_orders d
    ON o.id=md5('cakelytics-orders:' || to_char(d.order_date,'YYYY-MM-DD') || ':' || d.order_sequence)::uuid;
  IF inserted_order_count<>expected_order_count OR inserted_sales<>expected_sales THEN
    RAISE EXCEPTION 'Inserted sales validation failed: orders %, total %',inserted_order_count,inserted_sales;
  END IF;
  SELECT count(*) INTO window_order_count
  FROM public.orders o
  WHERE o.created_at >= (
      SELECT min(order_date)::timestamptz
      FROM fixture_orders
    )
    AND o.created_at < (
      SELECT (max(order_date) + 1)::timestamptz
      FROM fixture_orders
    );
  IF window_order_count <> expected_order_count + (SELECT count(*) FROM fixture_preserved_orders) THEN
    RAISE EXCEPTION 'Replacement-range sales validation failed: orders %, expected %',
      window_order_count,expected_order_count + (SELECT count(*) FROM fixture_preserved_orders);
  END IF;
  SELECT count(*) INTO item_count
  FROM public.order_items oi
  JOIN fixture_orders d
    ON oi.order_id=md5('cakelytics-orders:' || to_char(d.order_date,'YYYY-MM-DD') || ':' || d.order_sequence)::uuid;
  IF item_count<>expected_order_count THEN RAISE EXCEPTION 'Sales item validation failed: rows %',item_count; END IF;
  SELECT count(*),coalesce(sum(cost),0),count(DISTINCT purchase_date)
  INTO expected_expense_count,expected_total_expenses,expense_day_count
  FROM fixture_expenses;
  IF expense_day_count<>day_count OR expected_expense_count<day_count THEN
    RAISE EXCEPTION 'Daily restock coverage failed: restock days %, sales days %',
      expense_day_count,day_count;
  END IF;
  IF EXISTS (
    SELECT order_date FROM fixture_orders GROUP BY order_date
    EXCEPT
    SELECT purchase_date FROM fixture_expenses
  ) OR EXISTS (
    SELECT purchase_date FROM fixture_expenses
    EXCEPT
    SELECT order_date FROM fixture_orders
  ) THEN
    RAISE EXCEPTION 'Every sales date must have a matching restock date';
  END IF;
  SELECT count(*) INTO invalid_expense_day_count
  FROM (
    SELECT (l.created_at AT TIME ZONE 'Asia/Manila')::date AS expense_date,sum(l.cost) AS daily_expenses
    FROM public.inventory_logs l
    WHERE l.transaction_type='IN'
      AND l.voided_at IS NULL
      AND l.created_at >= (SELECT min(order_date)::timestamptz FROM fixture_orders)
      AND l.created_at < (SELECT (max(order_date) + 1)::timestamptz FROM fixture_orders)
      AND lower(btrim(COALESCE(l.action, ''))) NOT IN ('waste', 'void waste (pagtatama)')
    GROUP BY 1
  ) e
  JOIN (
    SELECT order_date,sum(quantity*unit_price) AS daily_sales
    FROM fixture_orders
    GROUP BY order_date
  ) s ON s.order_date=e.expense_date
  WHERE e.daily_expenses>=s.daily_sales;
  IF invalid_expense_day_count>0 OR expected_total_expenses>=expected_sales THEN
    RAISE EXCEPTION 'Restock expenses must remain below sales for every day and for the full range';
  END IF;
  SELECT count(*),coalesce(sum(l.cost),0)
  INTO expense_count,total_expenses
  FROM public.inventory_logs l
  JOIN fixture_expenses e
    ON l.id=md5('cakelytics-restock:' || to_char(e.purchase_date,'YYYY-MM-DD') || ':' || e.item_name)::uuid
  WHERE l.transaction_type='IN' AND l.voided_at IS NULL;
  IF expense_count<>expected_expense_count OR total_expenses<>expected_total_expenses THEN
    RAISE EXCEPTION 'Restock validation failed: entries %, total %, expected entries %, total %',
      expense_count,total_expenses,expected_expense_count,expected_total_expenses;
  END IF;
  SELECT count(*) INTO window_expense_count
  FROM public.inventory_logs l
  WHERE l.created_at >= (
      SELECT min(order_date)::timestamptz
      FROM fixture_orders
    )
    AND l.created_at < (
      SELECT (max(order_date) + 1)::timestamptz
      FROM fixture_orders
    )
    AND l.transaction_type='IN'
    AND l.voided_at IS NULL
    AND COALESCE(l.remaining_quantity, 0) = 0
    AND lower(btrim(COALESCE(l.action, ''))) NOT IN ('waste', 'void waste (pagtatama)');
  IF window_expense_count<>expected_expense_count THEN
    RAISE EXCEPTION 'Replacement-range restock validation failed: entries %, expected %',
      window_expense_count,expected_expense_count;
  END IF;
  SELECT count(*) INTO expected_out_count FROM fixture_outs;
  SELECT count(*) INTO out_count
  FROM public.inventory_logs l
  JOIN fixture_outs d
    ON l.id=md5('cakelytics-out:' || to_char(d.order_date,'YYYY-MM-DD') || ':' || d.order_sequence || ':' || d.item_name)::uuid
  WHERE l.transaction_type='OUT' AND l.voided_at IS NULL;
  IF out_count<>expected_out_count THEN
    RAISE EXCEPTION 'OUT validation failed: rows %, expected %',out_count,expected_out_count;
  END IF;
  SELECT count(*) INTO window_out_count
  FROM public.inventory_logs l
  WHERE l.created_at >= (
      SELECT min(order_date)::timestamptz
      FROM fixture_orders
    )
    AND l.created_at < (
      SELECT (max(order_date) + 1)::timestamptz
      FROM fixture_orders
    )
    AND l.transaction_type='OUT'
    AND l.voided_at IS NULL
    AND lower(btrim(COALESCE(l.action, ''))) IN (
      'production',
      'production deduction',
      'order allocation',
      'order allocation / out',
      'simulated production deduction',
      'simulated order allocation / out'
    );
  IF window_out_count<>expected_out_count THEN
    RAISE EXCEPTION 'Replacement-range OUT validation failed: rows %, expected %',
      window_out_count,expected_out_count;
  END IF;
END $$;

COMMIT;