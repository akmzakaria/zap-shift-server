const express = require('express')
const cors = require('cors')
const app = express()
require('dotenv').config()
const { MongoClient, ServerApiVersion, ObjectId } = require('mongodb')
const stripe = require('stripe')(process.env.STRIPE_SECRET)

const port = process.env.PORT || 5000

// firebase service account
const admin = require('firebase-admin')

// const serviceAccount = require('./zap-shift-akm-firebase-adminsdk.json')

// const serviceAccount = require("./firebase-admin-key.json");

const decoded = Buffer.from(process.env.FB_SERVICE_KEY, 'base64').toString('utf8')
const serviceAccount = JSON.parse(decoded)

admin.initializeApp({
  credential: admin.credential.cert(serviceAccount),
})

// generating tracking Id
const crypto = require('crypto')
const { count } = require('console')

function generateTrackingId() {
  const prefix = 'PRCL'
  const date = new Date().toISOString().slice(0, 10).replace(/-/g, '') //YYYYMMDD
  const random = crypto.randomBytes(3).toString('hex').toUpperCase() //6 char random hex

  return `${prefix}-${date}-${random}`
}

// middleware
app.use(express.json())
app.use(cors())

const verifyFirebaseToken = async (req, res, next) => {
  const token = req.headers.authorization

  if (!token) {
    return res.status(401).send({ message: 'Unauthorized access' })
  }

  try {
    const tokenId = token.split(' ')[1]
    const decoded = await admin.auth().verifyIdToken(tokenId)
    console.log('decoded in the token', decoded)

    req.decoded_email = decoded.email

    next()
  } catch (err) {
    return res.status(401).send({ message: 'Unauthorized access!' })
  }
}

const uri = `mongodb+srv://${process.env.DB_USER}:${process.env.DB_PASS}@first-cloud.j7wkmls.mongodb.net/?appName=first-cloud`

// Create a MongoClient with a MongoClientOptions object to set the Stable API version
const client = new MongoClient(uri, {
  serverApi: {
    version: ServerApiVersion.v1,
    strict: true,
    deprecationErrors: true,
  },
})

async function run() {
  try {
    // Connect the client to the server	(optional starting in v4.7)
    // await client.connect()

    // create database and collection
    const db = client.db('zap_shift_db')
    const parcelColl = db.collection('parcels')
    const paymentColl = db.collection('payments')
    const userColl = db.collection('users')
    const riderColl = db.collection('riders')
    const trackingColl = db.collection('trackings')

    // middleware with database access
    // must be used before verifyFirebaseToken
    const verifyAdmin = async (req, res, next) => {
      const email = req.decoded_email
      const query = { email }
      const user = await userColl.findOne(query)

      if (!user || user.role !== 'admin') {
        return res.status(403).send({ message: 'Forbidden Access' })
      }

      next()
    }

    const verifyRider = async (req, res, next) => {
      const email = req.decoded_email
      const query = { email }
      const user = await userColl.findOne(query)

      if (!user || user.role !== 'rider') {
        return res.status(403).send({ message: 'Forbidden Access' })
      }

      next()
    }

    const logTracking = async (trackingId, status) => {
      const log = {
        trackingId,
        status,
        details: status.split('_').join(' '),
        createdAt: new Date(),
      }
      const result = await trackingColl.insertOne(log)
      return result
    }

    // users APIs
    app.post('/users', async (req, res) => {
      const user = req.body
      user.role = 'user'
      user.createdAt = new Date()

      const email = user.email

      const userExists = await userColl.findOne({ email })

      if (userExists) {
        return res.send({ message: 'user exists' })
      }

      const result = await userColl.insertOne(user)
      res.send(result)
    })

    app.get('/users', verifyFirebaseToken, async (req, res) => {
      const searchText = req.query.searchText
      const query = {}
      if (searchText) {
        // for single search field
        // query.name = { $regex: searchText, $options: 'i' }

        query.$or = [
          { name: { $regex: searchText, $options: 'i' } },
          { email: { $regex: searchText, $options: 'i' } },
        ]
      }

      const cursor = userColl.find(query).limit(5).sort({ createdAt: -1 })
      const result = await cursor.toArray()
      res.send(result)
    })

    // rider APIs
    app.post('/riders', async (req, res) => {
      const rider = req.body
      rider.status = 'pending'
      rider.createdAt = new Date()

      const result = await riderColl.insertOne(rider)
      res.send(result)
    })

    app.get('/riders', verifyFirebaseToken, verifyAdmin, async (req, res) => {
      const { status, riderDistrict, workStatus } = req.query
      const query = {}

      // if (req.query.status) {
      //   query.status = req.query.status
      // }

      if (riderDistrict) {
        query.riderDistrict = riderDistrict
      }

      if (status) {
        query.status = status
      }

      if (workStatus) {
        query.workStatus = workStatus
      }

      const cursor = riderColl.find(query)
      const result = await cursor.toArray()
      res.send(result)
    })

    app.get('/riders/delivery-per-day', async (req, res) => {
      const email = req.query.email

      // aggregate on percel
      const pipeline = [
        {
          $match: {
            riderEmail: email,
            deliveryStatus: 'parcel_delivered',
          },
        },
        {
          $lookup: {
            from: 'trackings',
            localField: 'trackingId',
            foreignField: 'trackingId',
            as: 'parcel_trackings',
          },
        },
        {
          $unwind: '$parcel_trackings',
        },
        {
          $match: {
            'parcel_trackings.status': 'parcel_delivered',
          },
        },
        {
          $addFields: {
            deliveryDay: {
              $dateToString: {
                format: '%Y-%m-%d',
                date: '$parcel_trackings.createdAt',
              },
            },
          },
        },
        {
          // group by date
          $group: {
            _id: '$deliveryDay',
            deliveredCount: { $sum: 1 },
          },
        },
      ]

      const result = await parcelColl.aggregate(pipeline).toArray()
      res.send(result)
    })

    app.patch('/riders/:id', verifyFirebaseToken, verifyAdmin, async (req, res) => {
      const status = req.body.status
      const id = req.params.id
      const query = { _id: new ObjectId(id) }
      const updatedDoc = {
        $set: {
          status: status,
          workStatus: 'available',
        },
      }
      const result = await riderColl.updateOne(query, updatedDoc)

      if (status === 'approved') {
        const email = req.body.email
        const userQuery = { email }
        const updateUser = {
          $set: {
            role: 'rider',
          },
        }
        await userColl.updateOne(userQuery, updateUser)
      }

      if (status === 'rejected') {
        const email = req.body.email
        const userQuery = { email }
        const updateUser = {
          $set: {
            role: 'user',
          },
        }
        const userResult = await userColl.updateOne(userQuery, updateUser)
      }

      res.send(result)
    })

    app.patch('/users/:id/role', verifyFirebaseToken, verifyAdmin, async (req, res) => {
      const id = req.params.id
      const roleInfo = req.body
      const query = { _id: new ObjectId(id) }
      const updatedDoc = {
        $set: {
          role: roleInfo.role,
        },
      }
      const result = await userColl.updateOne(query, updatedDoc)
      res.send(result)
    })

    // app.get('/users/:id', async (req, res) => {})

    app.get('/users/:email/role', async (req, res) => {
      const email = req.params.email
      const query = { email }
      const user = await userColl.findOne(query)
      res.send({ role: user?.role || 'user' })
    })

    // parcel APIs
    app.get('/parcels', async (req, res) => {
      const query = {}
      const { email, deliveryStatus } = req.query

      // /parcel?email=''&
      if (email) {
        query.senderEmail = email
      }

      if (deliveryStatus) {
        query.deliveryStatus = deliveryStatus
      }

      const options = { sort: { createdAt: -1 } }

      const cursor = parcelColl.find(query, options)
      const result = await cursor.toArray()
      res.send(result)
    })

    app.get('/parcels/rider', async (req, res) => {
      const { riderEmail, deliveryStatus } = req.query
      const query = {}

      if (riderEmail) {
        query.riderEmail = riderEmail
      }
      if (deliveryStatus !== 'parcel_delivered') {
        // query.deliveryStatus = { $in: ['rider_assigned', 'rider_arriving'] }

        query.deliveryStatus = { $nin: ['parcel_delivered'] }
      } else {
        query.deliveryStatus = deliveryStatus
      }

      const cursor = parcelColl.find(query)
      const result = await cursor.toArray()
      res.send(result)
    })

    app.get('/parcels/:id', async (req, res) => {
      const id = req.params.id
      const query = { _id: new ObjectId(id) }
      const result = await parcelColl.findOne(query)
      res.send(result)
    })

    // to show in a chart
    app.get('/parcels/delivery-status/stats', async (req, res) => {
      const pipeline = [
        {
          $group: {
            _id: '$deliveryStatus',
            count: { $sum: 1 },
          },
        },
        {
          $project: {
            status: '$_id',
            count: 1,
            // _id: 0,
          },
        },
      ]

      const result = await parcelColl.aggregate(pipeline).toArray()
      res.send(result)
    })

    app.post('/parcels', async (req, res) => {
      const parcel = req.body
      const trackingId = generateTrackingId()
      // parcel created time
      parcel.createdAt = new Date()
      parcel.trackingId = trackingId

      logTracking(trackingId, 'parcel_created')

      const result = await parcelColl.insertOne(parcel)
      res.send(result)
    })

    // TODO: rename this to be specific like /parcels/:id/assign
    app.patch('/parcels/:id', async (req, res) => {
      const { riderId, riderName, riderEmail, trackingId } = req.body
      const id = req.params.id
      const query = { _id: new ObjectId(id) }

      const updatedDoc = {
        $set: {
          deliveryStatus: 'rider_assigned',
          riderId: riderId,
          riderName: riderName,
          riderEmail: riderEmail,
        },
      }

      const result = await parcelColl.updateOne(query, updatedDoc)

      // update rider info
      const riderQuery = { _id: new ObjectId(riderId) }
      const riderUpdatedDoc = {
        $set: {
          workStatus: 'in_delivery',
        },
      }

      const riderResult = await riderColl.updateOne(riderQuery, riderUpdatedDoc)

      logTracking(trackingId, 'rider_assigned')

      res.send(riderResult)
    })

    app.patch('/parcels/:id/status', async (req, res) => {
      const { deliveryStatus, riderId, trackingId } = req.body
      const query = { _id: new ObjectId(req.params.id) }
      const updatedDoc = {
        $set: {
          deliveryStatus: deliveryStatus,
        },
      }

      if (deliveryStatus === 'parcel_delivered') {
        // update rider info
        const riderQuery = { _id: new ObjectId(riderId) }
        const riderUpdatedDoc = {
          $set: {
            workStatus: 'available',
          },
        }

        const riderResult = await riderColl.updateOne(riderQuery, riderUpdatedDoc)
      }

      const result = await parcelColl.updateOne(query, updatedDoc)

      logTracking(trackingId, deliveryStatus)

      res.send(result)
    })

    app.delete('/parcels/:id', async (req, res) => {
      const id = req.params.id
      const query = { _id: new ObjectId(id) }
      const result = await parcelColl.deleteOne(query)
      res.send(result)
    })

    // payment APIs
    app.post('/payment-checkout-session', async (req, res) => {
      const paymentInfo = req.body
      const amount = parseInt(paymentInfo.cost) * 100

      const session = await stripe.checkout.sessions.create({
        line_items: [
          {
            price_data: {
              currency: 'USD',
              unit_amount: amount,
              product_data: {
                name: paymentInfo.parcelName,
              },
            },
            quantity: 1,
          },
        ],
        customer_email: paymentInfo.senderEmail,
        mode: 'payment',
        metadata: {
          parcelId: paymentInfo.parcelId,
          // parcelName: paymentInfo.parcelName,
          trackingId: paymentInfo.trackingId,
        },
        success_url: `${process.env.SITE_DOMAIN}/dashboard/payment-success?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${process.env.SITE_DOMAIN}/dashboard/payment-cancelled`,
      })

      // console.log(session)
      res.send({ url: session.url })
    })

    // check session
    app.patch('/payment-success', async (req, res) => {
      const sessionId = req.query.session_id
      // console.log('session id', sessionId)

      const session = await stripe.checkout.sessions.retrieve(sessionId)

      // console.log('session retrieve',session)

      // stops duplicate entry of existing payment
      const transectionId = session.payment_intent
      const query = { transectionId: transectionId }

      const paymentExist = await paymentColl.findOne(query)

      if (paymentExist) {
        return res.send({
          message: 'already exist',
          transectionId,
          trackingId: paymentExist.trackingId,
        })
      }

      // use the previous tracking id created during the parcel create which was set to the session during session creation
      const trackingId = session.metadata.trackingId

      if (session.payment_status === 'paid') {
        const id = session.metadata.parcelId
        const query = { _id: new ObjectId(id) }
        const update = {
          $set: {
            paymentStatus: 'paid',
            deliveryStatus: 'parcel_paid',
            // trackingId: trackingId,
          },
        }
        const result = await parcelColl.updateOne(query, update)

        const payment = {
          amount: session.amount_total / 100,
          currency: session.currency,
          customer_email: session.customer_email,
          parcelId: session.metadata.parcelId,
          parcelName: session.metadata.parcelName,
          transectionId: session.payment_intent,
          paymentStatus: session.payment_status,
          paidAt: new Date(),
          trackingId: trackingId,
        }

        const resultPayment = await paymentColl.insertOne(payment)

        logTracking(trackingId, 'parcel_paid')

        return res.send({
          success: true,
          modifyParcel: result,
          paymentInfo: resultPayment,
          trackingId: trackingId,
          transectionId: session.payment_intent,
        })
      }

      return res.send({ success: false })
    })

    // payment histry of user (email)
    app.get('/payments', verifyFirebaseToken, async (req, res) => {
      const email = req.query.email
      const query = {}

      // console.log('headers', req.headers)

      if (email) {
        query.customer_email = email

        // check email address
        if (email !== req.decoded_email) {
          return res.status(403).send({ message: 'Forbidden access!' })
        }
      }
      const cursor = paymentColl.find(query).sort({ paidAt: -1 })
      const result = await cursor.toArray()
      res.send(result)
    })

    // tracking APIs
    app.get(`/trackings/:trackingId/logs`, async (req, res) => {
      const trackingId = req.params.trackingId
      const query = { trackingId }
      const result = await trackingColl.find(query).toArray()
      res.send(result)
    })

    // Send a ping to confirm a successful connection
    // await client.db('admin').command({ ping: 1 })
    // console.log('Pinged your deployment. You successfully connected to MongoDB!')
  } finally {
    // Ensures that the client will close when you finish/error
    // await client.close();
  }
}
run().catch(console.dir)

app.get('/', (req, res) => {
  res.send('zap shift')
})

app.listen(port, () => {
  console.log(`Example app listening on port ${port}`)
})
