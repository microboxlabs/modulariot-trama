# Planted findings

Written by `generar.py` from the same records it writes to `mocks/datos/`. Cut-off date 2026-12-22. Amounts in CLP. Recipes run on this data must reproduce these figures.

## Market registrations

File `mercado/inscripciones.csv`: 27882 rows, 698933 registrations, months 2025-01 to 2026-11. Own brands ORVIK, TARUKA, MIRLO; nine competitors.

| Finding | Before | After |
| --- | --- | --- |
| Own brands' share of SUV in BIOBIO (Sep-Nov) | 8.0 % of 3305 | 4.5 % of 3541 |
| HAKON share of SUV in BIOBIO (Sep-Nov) | 8.6 % | 16.2 % |
| Pickups registered in TARAPACA, ANTOFAGASTA, ATACAMA (Jan-Nov) | 12282 | 15547 (26.6 %) |
| Pickups registered in the other regions (Jan-Nov) | 49771 | 51610 (3.7 %) |
| GLACIAR registrations that are 2.2 DIESEL MT (2025 vs Jul-Nov 2026) | 70.4 % | 21.3 % |
| CIELO registrations that are 1.6 MT (2025 vs Jul-Nov 2026) | 60.0 % | 17.2 % |

Segment x region cells where the own brands' combined share fell more than 2 points, Sep-Nov 2026 against Sep-Nov 2025, markets of 2000 units or more in Sep-Nov 2026:

| Region | Segment | Share 2025 | Share 2026 | Market 2026 |
| --- | --- | --- | --- | --- |
| BIOBIO | SUV | 8.0 % | 4.5 % | 3541 |

## SAP S/4HANA: Velmora Automotriz

Rows per entity set:

| Service / entity set | Rows |
| --- | --- |
| `API_BILLING_DOCUMENT_SRV/A_BillingDocument` | 8843 |
| `API_BILLING_DOCUMENT_SRV/A_BillingDocumentItem` | 19344 |
| `API_BUSINESS_PARTNER/A_BusinessPartnerAddress` | 75 |
| `API_BUSINESS_PARTNER/A_Customer` | 57 |
| `API_BUSINESS_PARTNER/A_CustomerSalesArea` | 57 |
| `API_BUSINESS_PARTNER/A_Supplier` | 18 |
| `API_BUSINESS_PARTNER/A_SupplierPurchasingOrg` | 18 |
| `API_MATERIAL_DOCUMENT_SRV/A_MaterialDocumentHeader` | 10263 |
| `API_MATERIAL_DOCUMENT_SRV/A_MaterialDocumentItem` | 30443 |
| `API_OPLACCTGDOCITEMCUBE_SRV/A_OperationalAcctgDocItemCube` | 20054 |
| `API_OUTBOUND_DELIVERY_SRV;v=0002/A_OutbDeliveryHeader` | 9059 |
| `API_OUTBOUND_DELIVERY_SRV;v=0002/A_OutbDeliveryItem` | 19792 |
| `API_PRODUCT_SRV/A_Product` | 74 |
| `API_PRODUCT_SRV/A_ProductDescription` | 74 |
| `API_PRODUCT_SRV/A_ProductValuation` | 222 |
| `API_PURCHASEORDER_PROCESS_SRV/A_PurchaseOrder` | 1620 |
| `API_PURCHASEORDER_PROCESS_SRV/A_PurchaseOrderItem` | 8142 |
| `API_PURCHASEORDER_PROCESS_SRV/A_PurchaseOrderScheduleLine` | 8142 |
| `API_SALES_ORDER_SRV/A_SalesOrder` | 8822 |
| `API_SALES_ORDER_SRV/A_SalesOrderItem` | 19603 |
| `API_SUPPLIERINVOICE_PROCESS_SRV/A_SuplrInvcItemPurOrdRef` | 7743 |
| `API_SUPPLIERINVOICE_PROCESS_SRV/A_SupplierInvoice` | 1573 |

Working capital at each month end (the last row is the cut-off). 90-day windows: DSO = open receivables / gross billing of the last 90 days x 90; DIO = stock value (vehicles and parts, quantity from material documents x `MovingAveragePrice`) / cost of sales of the last 90 days x 90; DPO = open payables / cost of sales of the last 90 days x 90; CCC = DSO + DIO - DPO. Receivables start in January 2025, so read the series from April 2025.

| Date | Receivables | Billing 90 d | Stock | Payables | Cost 90 d | DSO | DIO | DPO | CCC |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 2025-01-31 | 34.749.836.170 | 34.749.836.170 | 61.765.840.796 | 80.462.133.311 | 24.273.887.000 | 90.0 | 229.0 | 298.3 | 20.7 |
| 2025-02-28 | 67.300.926.000 | 89.102.896.960 | 65.238.944.190 | 99.510.621.486 | 62.262.649.000 | 68.0 | 94.3 | 143.8 | 18.4 |
| 2025-03-31 | 74.928.707.000 | 147.718.944.730 | 61.062.668.403 | 90.770.742.270 | 103.186.376.000 | 45.7 | 53.3 | 79.2 | 19.7 |
| 2025-04-30 | 72.360.093.190 | 173.445.413.120 | 62.402.283.066 | 94.678.430.357 | 121.160.801.000 | 37.5 | 46.4 | 70.3 | 13.6 |
| 2025-05-31 | 77.878.188.640 | 176.664.653.480 | 54.788.817.765 | 94.130.257.762 | 123.387.666.000 | 39.7 | 40.0 | 68.7 | 11.0 |
| 2025-06-30 | 74.560.194.940 | 174.838.447.350 | 58.471.573.840 | 92.033.592.912 | 122.126.445.000 | 38.4 | 43.1 | 67.8 | 13.6 |
| 2025-07-31 | 67.350.256.260 | 166.847.079.700 | 61.979.470.209 | 94.531.254.788 | 116.550.121.000 | 36.3 | 47.9 | 73.0 | 11.2 |
| 2025-08-31 | 76.304.536.210 | 168.131.766.810 | 58.741.326.868 | 92.869.311.870 | 117.459.774.000 | 40.8 | 45.0 | 71.2 | 14.7 |
| 2025-09-30 | 75.600.627.410 | 170.200.868.600 | 60.297.551.706 | 95.416.369.351 | 118.894.151.000 | 40.0 | 45.6 | 72.2 | 13.4 |
| 2025-10-31 | 73.292.551.010 | 174.726.377.910 | 68.632.308.232 | 101.975.165.665 | 122.056.000.000 | 37.8 | 50.6 | 75.2 | 13.2 |
| 2025-11-30 | 77.546.076.300 | 174.966.027.250 | 72.280.956.797 | 114.616.293.965 | 122.219.885.000 | 39.9 | 53.2 | 84.4 | 8.7 |
| 2025-12-31 | 89.850.758.410 | 191.510.235.490 | 63.485.724.482 | 109.546.151.244 | 133.743.519.000 | 42.2 | 42.7 | 73.7 | 11.2 |
| 2026-01-31 | 80.809.736.980 | 198.666.603.940 | 66.357.861.006 | 102.814.644.957 | 138.768.182.000 | 36.6 | 43.0 | 66.7 | 13.0 |
| 2026-02-28 | 79.844.704.100 | 200.377.162.300 | 71.035.938.280 | 107.653.348.033 | 139.945.453.000 | 35.9 | 45.7 | 69.2 | 12.3 |
| 2026-03-31 | 80.981.409.950 | 185.348.830.800 | 79.327.586.481 | 111.676.136.991 | 129.533.317.000 | 39.3 | 55.1 | 77.6 | 16.8 |
| 2026-04-30 | 84.595.137.690 | 183.658.964.160 | 83.689.243.702 | 110.071.042.168 | 128.338.307.000 | 41.5 | 58.7 | 77.2 | 23.0 |
| 2026-05-31 | 84.181.866.160 | 184.356.693.290 | 82.371.233.868 | 87.149.810.473 | 128.846.022.000 | 41.1 | 57.5 | 60.9 | 37.8 |
| 2026-06-30 | 80.849.129.550 | 186.447.453.080 | 90.718.426.603 | 65.898.536.789 | 130.296.386.000 | 39.0 | 62.7 | 45.5 | 56.2 |
| 2026-07-31 | 82.260.586.170 | 180.637.869.510 | 96.032.682.526 | 70.282.707.400 | 126.219.555.000 | 41.0 | 68.5 | 50.1 | 59.3 |
| 2026-08-31 | 86.919.122.010 | 178.720.003.630 | 96.781.200.779 | 69.130.530.473 | 124.897.525.000 | 43.8 | 69.7 | 49.8 | 63.7 |
| 2026-09-30 | 87.581.101.160 | 180.957.683.200 | 102.077.152.704 | 65.131.391.826 | 126.444.614.000 | 43.6 | 72.7 | 46.4 | 69.9 |
| 2026-10-31 | 85.986.806.990 | 180.655.731.410 | 107.432.634.943 | 69.567.032.430 | 126.202.546.000 | 42.8 | 76.6 | 49.6 | 69.8 |
| 2026-11-30 | 90.983.079.110 | 184.435.072.640 | 111.154.967.810 | 67.522.959.955 | 128.833.904.000 | 44.4 | 77.6 | 47.2 | 74.9 |
| 2026-12-22 | 103.201.005.460 | 186.379.280.360 | 123.319.047.813 | 76.334.997.385 | 130.217.984.000 | 49.8 | 85.2 | 52.8 | 82.3 |

OTIF per plant and quarter of the requested delivery date (orders with a requested date before the cut-off; an order is OTIF when every item reached its quantity with goods issues on or before the requested date):

| Quarter | 1100 Centro Pudahuel | 1200 Centro Antofagasta | 1300 Centro Talcahuano |
| --- | --- | --- | --- |
| 2025-T1 | 90.2 % (460/510) | 91.8 % (135/147) | 87.1 % (196/225) |
| 2025-T2 | 92.1 % (603/655) | 88.0 % (162/184) | 91.4 % (243/266) |
| 2025-T3 | 91.2 % (550/603) | 88.0 % (176/200) | 91.3 % (241/264) |
| 2025-T4 | 90.9 % (589/648) | 89.8 % (176/196) | 92.2 % (260/282) |
| 2026-T1 | 92.1 % (580/630) | 89.4 % (161/180) | 91.3 % (261/286) |
| 2026-T2 | 89.4 % (596/667) | 91.3 % (190/208) | 87.8 % (245/279) |
| 2026-T3 | 88.8 % (564/635) | 91.0 % (182/200) | 87.5 % (238/272) |
| 2026-T4 | 90.6 % (511/564) | 61.4 % (113/184) | 92.2 % (238/258) |

Orders blocked by credit at the cut-off (`TotalCreditCheckStatus` = B): 22, net value 1.637.783.000. Blocked more than 3 days: 15, net value 1.186.545.000.

| Order | Customer | Created | Days blocked | Net value |
| --- | --- | --- | --- | --- |
| 2108475 | Automotora Huala | 2026-12-01 | 21 | 38.104.000 |
| 2108490 | Constructora Cernícalo | 2026-12-01 | 21 | 64.284.000 |
| 2108539 | Constructora Cernícalo | 2026-12-03 | 19 | 66.759.000 |
| 2108556 | Servicios Mineros Canastero | 2026-12-04 | 18 | 111.850.000 |
| 2108573 | Servicios Mineros Canastero | 2026-12-05 | 17 | 50.682.000 |
| 2108588 | Servicios Mineros Canastero | 2026-12-07 | 15 | 52.758.000 |
| 2108598 | Arriendos Siete Colores | 2026-12-08 | 14 | 45.852.000 |
| 2108606 | Automotora Huala | 2026-12-09 | 13 | 111.232.000 |
| 2108639 | Automotora Huala | 2026-12-11 | 11 | 157.784.000 |
| 2108660 | Automotora Huala | 2026-12-12 | 10 | 171.248.000 |
| 2108661 | Automotora Huala | 2026-12-12 | 10 | 67.056.000 |
| 2108666 | Servicios Mineros Canastero | 2026-12-12 | 10 | 143.796.000 |
| 2108667 | Servicios Mineros Canastero | 2026-12-12 | 10 | 36.066.000 |
| 2108742 | Arriendos Siete Colores | 2026-12-17 | 5 | 16.410.000 |
| 2108755 | Arriendos Carpintero | 2026-12-18 | 4 | 52.664.000 |
| 2108766 | Automotora Huala | 2026-12-19 | 3 | 13.464.000 |
| 2108778 | Servicios Mineros Canastero | 2026-12-19 | 3 | 35.616.000 |
| 2108782 | Constructora Cernícalo | 2026-12-19 | 3 | 74.598.000 |
| 2108800 | Rent a Car Concón | 2026-12-21 | 1 | 23.624.000 |
| 2108803 | Constructora Cernícalo | 2026-12-21 | 1 | 67.638.000 |
| 2108806 | Automotora Queltehue | 2026-12-22 | 0 | 207.768.000 |
| 2108816 | Servicios Mineros Canastero | 2026-12-22 | 0 | 28.530.000 |

Days from order to first delivery, by credit status (D = released by the credit area):

| Status | Year | Orders | Average days |
| --- | --- | --- | --- |
| A | 2025 | 4131 | 1.49 |
| A | 2026 | 4090 | 1.50 |
| D | 2025 | 240 | 4.45 |
| D | 2026 | 310 | 4.83 |

Receivables of Servicios Mineros Canastero overdue more than 90 days, at each month end:

| Date | Overdue > 90 days | All open |
| --- | --- | --- |
| 2026-05-31 | 0 | 893.619.790 |
| 2026-06-30 | 0 | 1.521.240.070 |
| 2026-07-31 | 0 | 1.673.381.570 |
| 2026-08-31 | 129.382.750 | 2.210.304.810 |
| 2026-09-30 | 378.464.030 | 2.754.429.930 |
| 2026-10-31 | 867.551.650 | 2.754.429.930 |
| 2026-11-30 | 1.521.240.070 | 3.202.806.460 |
| 2026-12-22 | 1.673.381.570 | 3.552.649.800 |

Receivables aging at the cut-off (days past `NetDueDate`):

| Bucket | Amount |
| --- | --- |
| Por vencer | 86.347.719.710 |
| 1-30 | 14.098.855.820 |
| 31-60 | 896.355.600 |
| 61-90 | 184.692.760 |
| > 90 | 1.673.381.570 |

Customers with receivables more than 90 days overdue at the cut-off: Servicios Mineros Canastero 1.673.381.570

Stock at the cut-off: 8764 vehicles, value 123.127.640.000 (quantity from material documents, value at `MovingAveragePrice`). Lots received more than 120 days before the cut-off: value 8.030.146.000 (6.5 % of the stock).

| Plant | Material | Description | Vehicles > 120 days | Value | Oldest receipt |
| --- | --- | --- | --- | --- | --- |
| 1100 | ORV-GLA-01 | Orvik Glaciar 2.2 Diésel MT | 213 | 4.275.975.000 | 2026-04-21 |
| 1100 | MIR-CIE-01 | Mirlo Cielo 1.6 MT | 140 | 1.441.020.000 | 2026-03-06 |
| 1300 | ORV-GLA-01 | Orvik Glaciar 2.2 Diésel MT | 51 | 1.023.825.000 | 2026-04-06 |
| 1200 | ORV-GLA-01 | Orvik Glaciar 2.2 Diésel MT | 35 | 702.625.000 | 2026-04-06 |
| 1300 | MIR-CIE-01 | Mirlo Cielo 1.6 MT | 30 | 308.790.000 | 2026-04-21 |
| 1200 | MIR-CIE-01 | Mirlo Cielo 1.6 MT | 27 | 277.911.000 | 2026-03-06 |

## SAP purchasing: Velmora Automotriz

Purchase orders: 1620 (502 vehicles, 230 services, 888 parts). Supplier invoices posted up to the cut-off: 1573. Open purchase orders without goods receipt at the cut-off: 42.

Spend by supplier: sum of `A_SuplrInvcItemPurOrdRef.SupplierInvoiceItemAmount` (net of IVA), by the year of the invoice `PostingDate`.

| Supplier | Name | 2025 | 2026 | Share of all | Cumulative |
| --- | --- | --- | --- | --- | --- |
| 2000001 | Orvik Motor Works | 179.776.431.320 | 210.358.389.940 | 36.0 % | 36.0 % |
| 2000002 | Taruka Industrial | 159.615.764.360 | 176.295.719.780 | 31.0 % | 66.9 % |
| 2000003 | Mirlo Automobile Group | 93.367.985.500 | 105.223.862.940 | 18.3 % | 85.2 % |
| 2000101 | Transportes Chirigüe Carga | 34.925.894.443 | 39.338.334.687 | 6.6 % | 91.8 % |
| 2000102 | Agencia de Aduanas Rara | 19.701.364.705 | 22.735.335.055 | 3.8 % | 95.6 % |
| 2000103 | Terminal Portuario Becacina | 15.035.374.911 | 16.189.659.612 | 2.8 % | 98.5 % |
| 2000201 | Distribuidora Repuestos Lenga | 3.188.232.013 | 3.924.793.161 | 0.6 % | 99.1 % |
| 2000209 | Láminas y Alarmas Notro | 1.453.332.412 | 1.597.692.331 | 0.3 % | 99.4 % |
| 2000203 | Seguridad Vial Coigüe | 1.157.322.219 | 1.271.331.093 | 0.2 % | 99.6 % |
| 2000206 | Accesorios Maitén | 675.957.492 | 734.643.351 | 0.1 % | 99.8 % |
| 2000202 | Lubricantes Tepa | 645.357.888 | 713.366.448 | 0.1 % | 99.9 % |
| 2000212 | Insumos de Taller Belloto | 213.185.694 | 229.346.113 | 0.0 % | 99.9 % |
| 2000208 | Frenos Mañío | 117.153.180 | 120.684.831 | 0.0 % | 99.9 % |
| 2000205 | Baterías Luma | 102.724.693 | 116.709.248 | 0.0 % | 100.0 % |
| 2000204 | Neumáticos Raulí | 69.810.175 | 75.332.091 | 0.0 % | 100.0 % |
| 2000210 | Filtros Avellano | 61.485.805 | 69.221.207 | 0.0 % | 100.0 % |
| 2000207 | Importadora Ulmo Partes | 52.682.334 | 61.599.168 | 0.0 % | 100.0 % |
| 2000211 | Iluminación Tineo | 39.580.399 | 44.207.498 | 0.0 % | 100.0 % |

Invoices posted in 2024 are left out of the year columns but count in the shares. Parts suppliers only: Distribuidora Repuestos Lenga 42.4 % of parts spend 17.253.284.637.

Invoices dated before their purchase order (`A_SupplierInvoice.DocumentDate` < `A_PurchaseOrder.CreationDate`): 101 of 1573, gross 65.828.522.429.

| Supplier | Name | Invoices before PO | Invoices | Gross amount |
| --- | --- | --- | --- | --- |
| 2000102 | Agencia de Aduanas Rara | 55 | 75 | 40.410.217.028 |
| 2000101 | Transportes Chirigüe Carga | 20 | 75 | 20.940.810.249 |
| 2000212 | Insumos de Taller Belloto | 9 | 75 | 71.417.215 |
| 2000211 | Iluminación Tineo | 9 | 74 | 13.948.590 |
| 2000103 | Terminal Portuario Becacina | 8 | 75 | 4.392.129.347 |

Late goods receipts: share of received purchase order items whose goods receipt `PostingDate` is after the schedule line `ScheduleLineDeliveryDate`, and average days late of the late ones, by half year of the receipt.

| Supplier | Name | 2024-S2 | 2025-S1 | 2025-S2 | 2026-S1 | 2026-S2 |
| --- | --- | --- | --- | --- | --- | --- |
| 2000001 | Orvik Motor Works | 12.6 % / 4.0 d (87) | 17.4 % / 2.5 d (403) | 17.4 % / 2.8 d (409) | 15.7 % / 2.2 d (402) | 21.9 % / 2.2 d (379) |
| 2000002 | Taruka Industrial | 0 % (73) | 13.5 % / 1.6 d (347) | 11.1 % / 2.8 d (351) | 19.4 % / 3.0 d (351) | 100.0 % / 16.7 d (348) |
| 2000003 | Mirlo Automobile Group | 14.9 % / 2.0 d (67) | 13.0 % / 2.3 d (332) | 16.5 % / 3.0 d (333) | 11.3 % / 3.2 d (328) | 17.6 % / 2.8 d (312) |
| 2000201 | Distribuidora Repuestos Lenga | 0 % (21) | 12.5 % / 2.5 d (112) | 0 % (126) | 21.6 % / 2.5 d (125) | 5.6 % / 3.0 d (126) |
| 2000202 | Lubricantes Tepa | 0 % (15) | 22.5 % / 2.9 d (80) | 16.7 % / 2.0 d (90) | 22.2 % / 1.5 d (90) | 27.8 % / 3.0 d (90) |
| 2000203 | Seguridad Vial Coigüe | 0 % (12) | 17.6 % / 2.0 d (68) | 5.6 % / 4.0 d (72) | 11.1 % / 2.0 d (72) | 16.7 % / 2.7 d (72) |
| 2000204 | Neumáticos Raulí | 33.3 % / 4.0 d (9) | 14.0 % / 2.0 d (43) | 12.0 % / 4.0 d (50) | 18.0 % / 3.3 d (50) | 14.0 % / 1.6 d (50) |
| 2000205 | Baterías Luma | 0 % (6) | 6.5 % / 3.0 d (31) | 11.1 % / 3.5 d (36) | 38.9 % / 2.6 d (36) | 5.6 % / 1.0 d (36) |
| 2000206 | Accesorios Maitén | 0 % (3) | 11.8 % / 2.0 d (17) | 16.7 % / 3.0 d (18) | 16.7 % / 3.3 d (18) | 5.6 % / 3.0 d (18) |
| 2000207 | Importadora Ulmo Partes | 0 % (6) | 18.9 % / 7.7 d (37) | 21.7 % / 7.4 d (46) | 31.8 % / 7.0 d (44) | 37.2 % / 7.6 d (43) |
| 2000208 | Frenos Mañío | 33.3 % / 4.0 d (9) | 6.5 % / 4.0 d (46) | 5.7 % / 1.0 d (53) | 24.0 % / 2.2 d (50) | 36.0 % / 2.7 d (50) |
| 2000209 | Láminas y Alarmas Notro | 0 % (9) | 19.1 % / 2.7 d (47) | 33.3 % / 3.2 d (54) | 22.2 % / 2.8 d (54) | 16.7 % / 2.7 d (54) |
| 2000210 | Filtros Avellano | 0 % (12) | 9.2 % / 3.7 d (65) | 22.2 % / 1.8 d (72) | 11.1 % / 2.5 d (72) | 27.8 % / 1.4 d (72) |
| 2000211 | Iluminación Tineo | 33.3 % / 4.0 d (9) | 27.7 % / 2.9 d (47) | 27.8 % / 2.6 d (54) | 16.7 % / 2.7 d (54) | 0 % (54) |
| 2000212 | Insumos de Taller Belloto | 0 % (12) | 6.2 % / 1.0 d (64) | 11.1 % / 1.5 d (72) | 5.6 % / 2.0 d (72) | 11.3 % / 2.5 d (71) |

Taruka Industrial from 2026-07-01, average days late per goods receipt by plant: 1100 14.2 d (12 receipts), 1200 19.1 d (14 receipts), 1300 14.6 d (12 receipts).

Parts purchase order items priced more than 5 % above the previous purchase order item of the same material and plant (by `PurchaseOrderDate`, then purchase order number; unit price `NetPriceAmount` / `NetPriceQuantity`). Extra cost = (price - previous price) x quantity.

| Supplier | Name | Year | Items above | Items compared | Extra cost |
| --- | --- | --- | --- | --- | --- |
| 2000201 | Distribuidora Repuestos Lenga | 2026 | 36 | 251 | 96.832.288 |

## Salesforce: Velmora Automotriz

Rows per object:

| Object | Rows |
| --- | --- |
| `User` | 89 |
| `Account` | 5291 |
| `Lead` | 14999 |
| `Opportunity` | 5732 |
| `OpportunityHistory` | 21858 |
| `Product2` | 32 |
| `Pricebook2` | 1 |
| `PricebookEntry` | 32 |
| `OpportunityLineItem` | 5876 |
| `Campaign` | 16 |

Win rate 2025 (won / closed, by `CloseDate`): 865 / 2688 = 32.2 %.

Win rate 2026 (won / closed, by `CloseDate`): 896 / 2741 = 32.7 %.

Test drive to sale (closed opportunities that reached `Prueba de manejo`; won / closed): Automotora Tiuque 15/127 = 11.8 %; rest of the network 1572/3682 = 42.7 %.

Open opportunities in `Cotización` whose last stage change is more than 30 days before the cut-off (`LastStageChangeDate` < 2026-11-22): 126, amount 16.660.057.730. Most: Flotas (venta directa) 30, Automotora Bandurria 20, Automotora Cachaña 17, Automotora Queltehue 7, Automotora Cometocino 5.

Opportunities whose close date moved later 3 or more times between 2026-10-01 and the cut-off (`OpportunityHistory` rows with `CloseDate` > `PrevCloseDate`, open stages): 114, amount 12.045.744.390; still open 105.

Lead follow-up (`FirstCallDateTime` - `CreatedDate`), all leads:

| Source | Leads | Median hours | Never called |
| --- | --- | --- | --- |
| Showroom | 3240 | 0.2 | 2.3 % |
| Teléfono | 1028 | 0.5 | 3.9 % |
| Referido | 1213 | 3.1 | 9.9 % |
| Web | 6000 | 14.3 | 12.4 % |
| Evento | 1229 | 25.9 | 13.0 % |
| Campaña digital | 2289 | 48.7 | 26.4 % |

Leads converted: 5234 of 14999 (34.9 %).

Median cycle of won opportunities (created to `CloseDate`): Flota 43.0 days (174), Particular 21 days (1587).

## Odoo 17: Suministros Tornavela

Rows per model: see the table above in this section's last part.

Confirmed sales (`sale.order.line` with order state `sale`): 10.354.155.832 over 2857 orders.

Margin by customer industry (`res.partner.industry_id`), sum of `margin` / sum of `price_subtotal`, confirmed lines:

| Industry | Sales | Margin | Margin % |
| --- | --- | --- | --- |
| Minería | 3.182.847.348 | 930.884.869 | 29.2 % |
| Construcción | 1.217.608.691 | -62.170.379 | -5.1 % |
| Manufactura | 3.506.544.887 | 1.014.390.143 | 28.9 % |
| Agroindustria | 1.345.456.634 | 380.459.240 | 28.3 % |
| Pesca y acuicultura | 508.649.452 | 148.551.150 | 29.2 % |
| Distribución | 593.048.820 | 128.541.720 | 21.7 % |

ABC by confirmed sales (class A until 80 % of the cumulative sales, B until 95 %, C the rest; a product is A when the sales before it are under 80 %): A 93 products 80.1 %, B 180 products 14.9 %, C 396 products 5.0 %
Products without confirmed sales: 58.

Stock at the cut-off (`stock.quant` in WH/Stock x `standard_price`): 630 products, value 924.130.962.
Dead stock (stock > 0 and no done outgoing `stock.move` after 2026-06-25): 226 products, value 110.274.349 = 11.9 % of the stock value.

Overdue customer invoices at the cut-off (`out_invoice`, posted, `amount_residual` > 0, `invoice_date_due` < 2026-12-22): 691.512.226 in 28 customers. Top three: Montajes Industriales Lingue Canastero S.A. 239.783.018, Constructora Espino Bandurria SpA 204.967.792, Maestranza Corcolén Ltda. 152.946.213; together 86.4 %.

Rows per model:

| Model | Rows |
| --- | --- |
| `account.move` | 3652 |
| `account.payment.term` | 3 |
| `product.category` | 11 |
| `product.product` | 727 |
| `product.template` | 727 |
| `purchase.order` | 808 |
| `purchase.order.line` | 2211 |
| `res.company` | 1 |
| `res.country` | 1 |
| `res.country.state` | 16 |
| `res.currency` | 1 |
| `res.partner` | 291 |
| `res.partner.industry` | 6 |
| `res.users` | 9 |
| `sale.order` | 3001 |
| `sale.order.line` | 10718 |
| `stock.location` | 7 |
| `stock.move` | 12577 |
| `stock.quant` | 630 |
