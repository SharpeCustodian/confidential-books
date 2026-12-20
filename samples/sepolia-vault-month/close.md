# Confidential vault books: fund, 2026-12-03 to 2026-12-03

Opening block 12261642 (2026-12-03T07:05:48Z), closing block 12262184 (2026-12-03T09:10:00Z). Amounts in USD; cUSDC at face.

```
                          opening          closing
cUSDC wallet                  0.000000     52000.000000
vault shares (units)          0.000000     35000.000000
vault position                0.000000     35000.000000
deposits in transit           0.000000      3000.000000
withdrawals in transit        0.000000         0.000000
total                         0.000000     90000.000000

money in from outside (shield - unshield + transfers): 90000.000000
yield income for the period:                           0.000000
rounding in batch rates (a cost):                      0.000000
net income:                                            0.000000
```

Still in a batch at the close: deposit batch 2020 (Pending) 3000.000000 cUSDC.

## Checks
- cUSDC wallet: ledger 52000.000000, decrypted 52000.000000: TIES
- shares held (units): ledger 35000.000000, decrypted 35000.000000: TIES
- vault position (USD): ledger 35000.000000, decrypted 35000.000000: TIES
- deposits in transit: ledger 3000.000000, decrypted 3000.000000: TIES
- withdrawals in transit: ledger 0.000000, decrypted 0.000000: TIES
- trial balance: 0.000000
- income two ways: entries 0.000000, close - open - outside money 0.000000: AGREE
- deposit batch 2018: my net 60000.000000 x public rate 1.000000 = 60000.000000; received 60000.000000 AGREE
- withdrawal batch 2017: my net 25000.000000 x public rate 1.000000 = 25000.000000; received 25000.000000 AGREE
- every movement read twice (event amount vs balance step) and all agree
- hourly marks: shares decrypted at each mark = ledger shares: yes, every mark

## Problems
None.
