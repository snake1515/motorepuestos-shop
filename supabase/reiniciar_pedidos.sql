truncate table order_items, orders restart identity;

select count(*) as pedidos, (select last_value from orders_id_seq) as contador from orders;
