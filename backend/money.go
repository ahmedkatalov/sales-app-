package main

import (
	"math"
	"math/big"
	"strconv"
)

// Ниже этого предела рубли можно передать через JSON и обратно без потери копеек.
const maxSaleCents = 1<<52 - 1

// decimalProduct округляет произведение до целого, ровно половину — от нуля.
// Для цены и количества берём исходную десятичную запись, иначе, например,
// 1.005 * 100 в двоичной арифметике может стать 100.49999999999999.
func decimalProduct(a, b float64, scale int64) int64 {
	parse := func(n float64) *big.Rat {
		r, _ := new(big.Rat).SetString(strconv.FormatFloat(n, 'f', -1, 64))
		return r
	}
	x, y := parse(a), parse(b)
	if x == nil || y == nil {
		return maxSaleCents + 1
	}
	x.Mul(x, y).Mul(x, big.NewRat(scale, 1))
	n := new(big.Int).Abs(x.Num())
	n.Add(n, new(big.Int).Rsh(x.Denom(), 1)).Quo(n, x.Denom())
	if !n.IsInt64() {
		return maxSaleCents + 1
	}
	return int64(x.Sign()) * n.Int64()
}

func roundMoney(amount float64) float64 {
	if math.IsNaN(amount) || math.IsInf(amount, 0) || math.Abs(amount) > maxSaleCents/100.0 {
		return amount
	}
	return float64(moneyCents(amount)) / 100
}

func moneyCents(amount float64) int64 {
	cents := int64(math.Round(amount * 100))
	if float64(cents)/100 == amount {
		return cents
	}
	return decimalProduct(amount, 1, 100)
}

// Выручку распределяем по накопленной сумме, чтобы из-за округления каждой
// позиции по отдельности не терять копейки. Последняя строка замыкает итог.
func allocateSaleRevenue(s *Sale) {
	var subtotal, cumulative, assigned int64
	// У старых чеков subtotal иногда пуст или не совпадает с суммой
	// округлённых строк. Сумма оплаты остаётся источником итоговой выручки.
	for i := range s.Items {
		subtotal += moneyCents(s.Items[i].Total)
	}
	total := moneyCents(s.Total)
	for i := range s.Items {
		item := &s.Items[i]
		cumulative += moneyCents(item.Total)
		target := total
		if i < len(s.Items)-1 && subtotal > 0 {
			target = cumulative
			if subtotal != total {
				// Произведение двух сумм в копейках может не поместиться в int64.
				n := new(big.Int).Mul(big.NewInt(cumulative), big.NewInt(total))
				n.Add(n, big.NewInt(subtotal/2))
				target = n.Quo(n, big.NewInt(subtotal)).Int64()
			}
		}
		item.NetTotal = float64(target-assigned) / 100
		assigned = target
	}
}
